import { acquireDataDirLock } from "@nexus/db";
import { rm, utimes, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { openDatabase } from "./database.ts";
import { userRows } from "./testing/kit.ts";
import {
  PASSWORD,
  SPAWNING,
  counts,
  dataDirs,
  dataDirLockFile,
  fileExists,
  hardKillApi,
  pidFile,
  readLock,
  runCreateUser,
  startApi,
  stopApi,
  untilListening,
  writeLock,
  type LockRecord,
} from "./testing/create-user.ts";

const dirs = dataDirs();

afterAll(async () => {
  await dirs.removeAll();
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const MALLORY = ["--username", "mallory", "--password-stdin"];

/** 另一台机器留下的占位锁：机器名是编的，进程号挑一个不像在跑的。 */
function foreignLock(): LockRecord {
  return {
    token: "elsewhere",
    pid: 4242,
    host: "another-machine",
    holder: "service",
    startedAt: "2026-12-03T01:02:03.000Z",
  };
}

async function loginStatus(port: number, username: string, password: string): Promise<number> {
  const reply = await fetch(`http://127.0.0.1:${String(port)}/api/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  return reply.status;
}

/**
 * 「库被谁占着」的判定（审查 D-11、移交项 4；规格 I-46）。
 *
 * 进程内的库一次只能被一个进程打开。原先脚本只看数据目录里有没有 postmaster.pid，可那个文件是库自己写的：
 * 库一被 new 就开始开，pid 要三四秒后才落盘，这会儿盘上什么都没有，脚本以为没人占着也去开——
 * 两个进程各看各的库，脚本照样打印「created」，账号却丢了，脚本还可能卡住不退（2026-12-03 T-0045 实弹）。
 * 现在开库之前先在数据目录上落一把占位锁（packages/db/src/lock.ts），服务与脚本走同一个入口拿它。
 *
 * 每条用自己的数据目录，并跑（同 create-user.integration.test.ts 的说明）。
 */
describe.concurrent("建账号脚本与服务抢数据目录（审查 D-11）", () => {
  it(
    "服务已经开始打开数据目录、库还没落盘的这几秒里建号：脚本拒，说清是谁占着，没碰库；服务照常开库；服务放手后就能建",
    async () => {
      const dataDir = await dirs.fresh();
      // 服务那头停在「刚拿好占位锁、还没开始开库」的那一瞬：真服务里这两步紧挨着，锁在前（createDatabase）。
      // 不能拿 createDatabase 停在这一瞬：库一被 new 就自己开始开，几秒后 pid 照样落盘，窗口就过去了。
      const serviceLock = await acquireDataDirLock(join(dataDir, "pgdata"), "service");
      expect(await fileExists(pidFile(dataDir))).toBe(false);

      const refused = await runCreateUser(MALLORY, `${PASSWORD}\n`, dataDir);
      expect(refused.code).toBe(1);
      expect(refused.stdout).toBe("");
      expect(refused.stderr).toContain("正被另一个进程打开");
      // 说清是谁：这台机器上的这一个进程（扮服务的测试进程自己），角色是服务，进程是今天起的；还指名了锁文件
      expect(refused.stderr).toContain(`进程 ${String(process.pid)}（服务，`);
      expect(refused.stderr).toContain(hostname());
      expect(refused.stderr).toContain(new Date().toISOString().slice(0, 10));
      expect(refused.stderr).toContain("先停服务再建号");
      expect(refused.stderr).toContain(dataDirLockFile(dataDir));
      // 被拒的脚本没碰库
      expect(await fileExists(pidFile(dataDir))).toBe(false);

      // 服务照常开库（走服务用的那个入口）：锁上记的是它，库里没有被拒的那次建号留下半行，关库就放开
      await serviceLock.release();
      const service = await openDatabase(
        { DATA_DIR: dataDir, DATABASE_URL: undefined },
        { holder: "service" },
      );
      expect(await readLock(dataDir)).toMatchObject({
        pid: process.pid,
        host: hostname(),
        holder: "service",
      });
      expect(await fileExists(pidFile(dataDir))).toBe(true);
      expect(await userRows(service.db)).toEqual([]);
      await service.close();
      expect(await fileExists(dataDirLockFile(dataDir))).toBe(false);

      const created = await runCreateUser(MALLORY, `${PASSWORD}\n`, dataDir);
      expect(created.code).toBe(0);
      expect(created.stdout).toBe("created mallory\n");
      expect(await counts(dataDir)).toEqual({ users: 1, created: 1 });
    },
    SPAWNING,
  );

  it(
    "真服务在跑时建号：拒，报的是那个服务的进程号，服务不受影响；服务被强杀后占位锁留在盘上，建号照常、不用手删；服务重新起来认得这个账号",
    async () => {
      const dataDir = await dirs.fresh();
      const service = startApi(dataDir);
      const port = await untilListening(service);
      try {
        const refused = await runCreateUser(MALLORY, `${PASSWORD}\n`, dataDir);
        expect(refused.code).toBe(1);
        expect(refused.stdout).toBe("");
        expect(refused.stderr).toContain(`进程 ${String(service.pid)}（服务，`);
        expect(refused.stderr).toContain(hostname());
        expect(refused.stderr).toContain("先停服务再建号");
        // 服务不受影响
        const health = await fetch(`http://127.0.0.1:${String(port)}/api/v1/system/health`);
        expect(health.status).toBe(200);
      } finally {
        await hardKillApi(service);
      }

      // 强杀不走收尾：占位锁和库自己的 pid 文件都留在盘上
      expect(await readLock(dataDir)).toMatchObject({ pid: service.pid, holder: "service" });
      expect(await fileExists(pidFile(dataDir))).toBe(true);

      const created = await runCreateUser(MALLORY, `${PASSWORD}\n`, dataDir);
      expect(created.code).toBe(0);
      expect(created.stdout).toBe("created mallory\n");
      expect(await counts(dataDir)).toEqual({ users: 1, created: 1 });

      const again = startApi(dataDir);
      try {
        const restarted = await untilListening(again);
        expect(await loginStatus(restarted, "mallory", PASSWORD)).toBe(200);
      } finally {
        await stopApi(again);
      }
    },
    SPAWNING,
  );

  it(
    "占位锁是别的机器留下的（这台机器查不到那个进程在不在）：拒，报出哪台机器、哪个进程号、什么时候，教人删哪个文件；库不动",
    async () => {
      const dataDir = await dirs.fresh();
      expect(
        (await runCreateUser(["--username", "alice", "--password-stdin"], `${PASSWORD}\n`, dataDir))
          .code,
      ).toBe(0);
      await writeLock(dataDir, foreignLock());

      const refused = await runCreateUser(MALLORY, `${PASSWORD}\n`, dataDir);
      expect(refused.code).toBe(1);
      expect(refused.stdout).toBe("");
      expect(refused.stderr).toContain("another-machine");
      expect(refused.stderr).toContain("进程 4242");
      expect(refused.stderr).toContain("2026-12-03T01:02:03.000Z");
      expect(refused.stderr).toContain(dataDirLockFile(dataDir));

      await rm(dataDirLockFile(dataDir));
      expect(await counts(dataDir)).toEqual({ users: 1, created: 1 });
    },
    SPAWNING,
  );

  it(
    "数据目录正被建账号脚本占着时起服务：起不来，退出码不是 0，标准错误说清是谁占着；脚本放手之后再起就起来",
    async () => {
      const dataDir = await dirs.fresh();
      // 测试进程扮建账号脚本：它还活着，就在这台机器上
      await writeLock(dataDir, {
        token: "script",
        pid: process.pid,
        host: hostname(),
        holder: "create-user",
        startedAt: new Date().toISOString(),
      });
      const run = startApi(dataDir);
      try {
        const outcome = await Promise.race([
          run.closed,
          sleep(60_000).then(() => "still-running" as const),
        ]);
        expect(outcome).not.toBe("still-running");
        expect(outcome).not.toBe(0);
        expect(run.stderr()).toContain("启动失败");
        expect(run.stderr()).toContain(`进程 ${String(process.pid)}（建账号脚本，`);
        expect(run.stderr()).toContain(hostname());
      } finally {
        await stopApi(run);
      }

      await rm(dataDirLockFile(dataDir));
      const again = startApi(dataDir);
      try {
        await untilListening(again);
      } finally {
        await stopApi(again);
      }
    },
    SPAWNING,
  );

  it(
    "连真库（DATABASE_URL）时不看占位锁：锁在也不拦，失败的原因是连不上库，锁原样没动",
    async () => {
      const dataDir = await dirs.fresh();
      await writeLock(dataDir, foreignLock());
      const run = await runCreateUser(MALLORY, `${PASSWORD}\n`, dataDir, {
        DATABASE_URL: "postgres://nobody@127.0.0.1:1/nexus",
      });
      expect(run.code).toBe(1);
      expect(run.stderr).not.toContain("正被另一个进程打开");
      expect(run.stderr).toMatch(/ECONNREFUSED/u);
      expect(await readLock(dataDir)).toEqual(foreignLock());
    },
    SPAWNING,
  );
});

/** 占位锁自己怎么判（packages/db/src/lock.ts）。不起进程，现场都是手写的。 */
describe.concurrent("数据目录的占位锁", () => {
  it("拿到了就挡住下一个，报的是占着的人；放手之后下一个才拿得到", async () => {
    const dataDir = await dirs.fresh();
    const first = await acquireDataDirLock(join(dataDir, "pgdata"), "service");
    expect(await readLock(dataDir)).toMatchObject({ pid: process.pid, host: hostname() });
    // 同一个进程再来拿也不行：一个进程里开两份同一个库目录，和两个进程各开一份是一回事
    await expect(acquireDataDirLock(join(dataDir, "pgdata"), "create-user")).rejects.toMatchObject({
      name: "DataDirLockedError",
      lockFile: dataDirLockFile(dataDir),
      status: {
        kind: "held",
        holder: { pid: process.pid, host: hostname(), holder: "service" },
      },
    });
    // 被拒的不动别人的锁
    expect(await readLock(dataDir)).toMatchObject({ holder: "service" });
    await first.release();
    expect(await fileExists(dataDirLockFile(dataDir))).toBe(false);

    const second = await acquireDataDirLock(join(dataDir, "pgdata"), "create-user");
    expect(await readLock(dataDir)).toMatchObject({ holder: "create-user" });
    await second.release();
  });

  it("持有者的进程已经不在了：接管，不用人手清", async () => {
    const dataDir = await dirs.fresh();
    // 进程号挑一个哪个系统都不会有的
    await writeLock(dataDir, {
      ...foreignLock(),
      pid: 2147483646,
      host: hostname(),
    });
    const lock = await acquireDataDirLock(join(dataDir, "pgdata"), "create-user");
    expect(await readLock(dataDir)).toMatchObject({ pid: process.pid, holder: "create-user" });
    await lock.release();
    expect(await fileExists(dataDirLockFile(dataDir))).toBe(false);
  });

  it("进程号还在（多半是被别的程序用掉了）、锁太久没人续命：也当死了，接管", async () => {
    const dataDir = await dirs.fresh();
    await writeLock(dataDir, {
      token: "stale",
      pid: process.pid,
      host: hostname(),
      holder: "service",
      startedAt: new Date().toISOString(),
    });
    const longAgo = new Date(Date.now() - 3 * 60_000);
    await utimes(dataDirLockFile(dataDir), longAgo, longAgo);
    const lock = await acquireDataDirLock(join(dataDir, "pgdata"), "create-user");
    expect((await readLock(dataDir))?.token).not.toBe("stale");
    await lock.release();
  });

  it("别的机器留下的、还在续命期内：不接管，照实报是另一台机器上的", async () => {
    const dataDir = await dirs.fresh();
    await writeLock(dataDir, foreignLock());
    await expect(acquireDataDirLock(join(dataDir, "pgdata"), "create-user")).rejects.toMatchObject({
      status: { kind: "elsewhere", holder: foreignLock() },
    });
    expect(await readLock(dataDir)).toEqual(foreignLock());
  });

  it("别的机器留下的、太久没人续命（数据目录挪过机器）：这台机器查不到那边，也接管", async () => {
    const dataDir = await dirs.fresh();
    await writeLock(dataDir, foreignLock());
    const longAgo = new Date(Date.now() - 3 * 60_000);
    await utimes(dataDirLockFile(dataDir), longAgo, longAgo);
    const lock = await acquireDataDirLock(join(dataDir, "pgdata"), "create-user");
    expect((await readLock(dataDir))?.pid).toBe(process.pid);
    await lock.release();
  });

  it("只放开自己的锁：拿着的时候文件已经被别人换了，就留着别人的", async () => {
    const dataDir = await dirs.fresh();
    const lock = await acquireDataDirLock(join(dataDir, "pgdata"), "service");
    await writeLock(dataDir, { ...foreignLock(), token: "successor" });
    await lock.release();
    expect((await readLock(dataDir))?.token).toBe("successor");
  });

  it("锁文件在、还是空的（另一个进程正在写）：等过一阵还空就报认不出是谁，不去清它", async () => {
    const dataDir = await dirs.fresh();
    await writeFile(dataDirLockFile(dataDir), "");
    await expect(acquireDataDirLock(join(dataDir, "pgdata"), "create-user")).rejects.toMatchObject({
      name: "DataDirLockedError",
      status: { kind: "unreadable" },
      lockFile: dataDirLockFile(dataDir),
    });
    expect(await fileExists(dataDirLockFile(dataDir))).toBe(true);
  });
});
