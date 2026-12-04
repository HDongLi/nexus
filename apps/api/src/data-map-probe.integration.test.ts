import { MEASURE_SCRIPT, parseMeasureOutput, toDataStates, type DataPath } from "@nexus/data-map";
import { chmod, mkdir, symlink, utimes } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { capability } from "./testing/deploy-flow.ts";
import {
  EPOCH,
  EPOCH_ISO,
  file,
  hasPosixTools,
  posix,
  probeDir,
  run,
} from "./testing/data-map-probe-kit.ts";

/**
 * 量文件的远端脚本拿系统的 POSIX 外壳对着真目录跑（设计 13「验证」；AGENTS.md 2026-11-30 的教训：假件演的是脚本的规矩，
 * 脚本本身要真跑过才算数）。这台机器有 sh、stat、du 才跑，否则跳过（Windows 开发机上有 Git 自带的那几个，会跑）；
 * 权限不够的那条只在类 Unix 上跑（Windows 的 chmod 管不住 sh 的 test），符号链接那条在建不了链接的机器上跳过。
 * 不连任何服务器、不要数据库。完整性检查的脚本和收尾脚本在 data-map-audit-probe
 * （2026-12-04 审查 D-01、D-03 各补一条之后这个文件过了 400 行，照铁律 8 拆成两个）。
 */

const probe = probeDir("nexus-data-map-measure-probe-");
const dir = probe.dir;

describe.skipIf(!hasPosixTools)("量文件的脚本（规格 DM-32 到 DM-34）", () => {
  beforeAll(() => probe.make(), 30_000);
  afterAll(() => probe.drop());

  it("两处落点五条路径：库文件带侧车、目录、不在的、声明是文件实际是目录、另一个库文件带回滚日志——十三格的行解析后逐字段对上", async () => {
    // 数据根目录是 one：声明里的路径相对它（data/app.db、files/pdfs、looks-dir.db 都在 one 之下）。
    const one = dir("measure", "one");
    const two = dir("measure", "two");
    await file(join(one, "data", "app.db"), "hello\n");
    await file(join(one, "data", "app.db-wal"), "wal", EPOCH + 1);
    await mkdir(join(one, "files", "pdfs"), { recursive: true });
    await utimes(
      join(one, "files", "pdfs"),
      new Date((EPOCH + 2) * 1000),
      new Date((EPOCH + 2) * 1000),
    );
    await mkdir(join(one, "looks-dir.db"), { recursive: true });
    // 声明里有、父目录从来没建过的（never-made/inner.db）：也是「不在」，不是「量不到」。
    await file(join(two, "notes.sqlite3"), "n".repeat(10));
    await file(join(two, "notes.sqlite3-journal"), "j".repeat(4), EPOCH + 3);

    const paths: DataPath[] = [
      { path: "data/app.db", kind: "file", note: "" },
      { path: "files/pdfs", kind: "dir", note: "" },
      { path: "gone.txt", kind: "file", note: "" },
      { path: "looks-dir.db", kind: "file", note: "" },
      { path: "never-made/inner.db", kind: "file", note: "" },
    ];
    const ran = await run(
      MEASURE_SCRIPT,
      [
        posix(one),
        "5",
        "file",
        "data/app.db",
        "dir",
        "files/pdfs",
        "file",
        "gone.txt",
        "file",
        "looks-dir.db",
        "file",
        "never-made/inner.db",
        posix(two),
        "1",
        "file",
        "notes.sqlite3",
      ],
      dir(),
    );
    expect(ran.code, ran.stderr).toBe(0);
    const lines = parseMeasureOutput(ran.stdout, () => undefined);
    expect([...lines.keys()].sort()).toEqual(["0:0", "0:1", "0:2", "0:3", "0:4", "1:0"]);
    expect(toDataStates(paths, lines, 0)).toEqual([
      {
        path: "data/app.db",
        kind: "file",
        state: "present",
        isDir: false,
        size: 6,
        modifiedAt: EPOCH_ISO,
        sidecars: {
          wal: { size: 3, modifiedAt: new Date((EPOCH + 1) * 1000).toISOString() },
          shm: null,
          journal: null,
        },
        reason: "",
      },
      {
        path: "files/pdfs",
        kind: "dir",
        state: "present",
        isDir: true,
        size: null,
        modifiedAt: new Date((EPOCH + 2) * 1000).toISOString(),
        sidecars: null,
        reason: "",
      },
      {
        path: "gone.txt",
        kind: "file",
        state: "missing",
        isDir: false,
        size: null,
        modifiedAt: "",
        sidecars: null,
        reason: "",
      },
      {
        path: "looks-dir.db",
        kind: "file",
        state: "present",
        isDir: true,
        size: null,
        modifiedAt: expect.any(String),
        sidecars: { wal: null, shm: null, journal: null },
        reason: "",
      },
      {
        path: "never-made/inner.db",
        kind: "file",
        state: "missing",
        isDir: false,
        size: null,
        modifiedAt: "",
        sidecars: { wal: null, shm: null, journal: null },
        reason: "",
      },
    ]);
    expect(toDataStates([{ path: "notes.sqlite3", kind: "file", note: "" }], lines, 1)).toEqual([
      expect.objectContaining({
        state: "present",
        size: 10,
        sidecars: {
          wal: null,
          shm: null,
          journal: { size: 4, modifiedAt: new Date((EPOCH + 3) * 1000).toISOString() },
        },
      }),
    ]);
  }, 60_000);

  it.skipIf(process.platform === "win32")(
    "一条权限不够（文件不可读）、父目录不可进：unreadable 加 permission；同一落点的另一条照常 present；脚本仍退出 0",
    async () => {
      const spot = dir("measure-perm");
      await file(join(spot, "data", "app.db"), "hello\n");
      await file(join(spot, "data", "locked.db"), "secret\n");
      await mkdir(join(spot, "data", "vault"), { recursive: true });
      await file(join(spot, "data", "vault", "inner.db"), "x\n");
      await chmod(join(spot, "data", "locked.db"), 0o000);
      await chmod(join(spot, "data", "vault"), 0o600);
      // 一个进不去的父目录下的路径：stat 也量不出大小——必须是「量不到」，不能因为大小是空的就当成「不在」。
      const paths: DataPath[] = [
        { path: "data/app.db", kind: "file", note: "" },
        { path: "data/locked.db", kind: "file", note: "" },
        { path: "data/vault/inner.db", kind: "file", note: "" },
      ];
      try {
        const ran = await run(
          MEASURE_SCRIPT,
          [
            posix(spot),
            "3",
            "file",
            "data/app.db",
            "file",
            "data/locked.db",
            "file",
            "data/vault/inner.db",
          ],
          dir(),
        );
        expect(ran.code, ran.stderr).toBe(0);
        const states = toDataStates(
          paths,
          parseMeasureOutput(ran.stdout, () => undefined),
          0,
        );
        expect(states.map((state) => [state.state, state.reason])).toEqual([
          ["present", ""],
          ["unreadable", "权限不够，量不到"],
          ["unreadable", "权限不够，量不到"],
        ]);
      } finally {
        // 收尾要删得掉：先把权限放回来。
        await chmod(join(spot, "data", "locked.db"), 0o644).catch(() => undefined);
        await chmod(join(spot, "data", "vault"), 0o755).catch(() => undefined);
      }
    },
    60_000,
  );

  it("上一级是个普通文件（数据根目录里一个 afile，声明 afile/x.db）：这条路径不可能在——missing，不是「量不到」（审查 D-03）", async () => {
    const spot = dir("measure-file-parent");
    await file(join(spot, "afile"), "f\n");
    const paths: DataPath[] = [
      { path: "afile/x.db", kind: "file", note: "" },
      { path: "afile", kind: "file", note: "" },
    ];
    const ran = await run(
      MEASURE_SCRIPT,
      [posix(spot), "2", "file", "afile/x.db", "file", "afile"],
      dir(),
    );
    expect(ran.code, ran.stderr).toBe(0);
    const states = toDataStates(
      paths,
      parseMeasureOutput(ran.stdout, () => undefined),
      0,
    );
    // 最近的在的祖先（afile）不是目录：不在。afile 自己照常量得到（在的分支里祖先一定是目录，不受影响）。
    expect(states.map((state) => [state.state, state.reason])).toEqual([
      ["missing", ""],
      ["present", ""],
    ]);
    expect(states[1]?.size).toBe(2);
  }, 60_000);

  it.skipIf(!capability.canSymlink)(
    "声明路径是符号链接（建不了符号链接的机器跳过）：大小、修改时刻、侧车都是目标的，不是链接自己的（审查 D-01）；悬空的链接是 missing",
    async () => {
      const spot = dir("measure-link");
      // 把库挪到别处、数据根目录里原地留一个链接的样子：目标 10 字节、时刻是 EPOCH+7；绝对目标的链接和相对目标的链接各一条。
      await file(join(spot, "moved", "real.db"), "0123456789", EPOCH + 7);
      await file(join(spot, "moved", "real.db-wal"), "w", EPOCH + 8);
      await symlink(join(spot, "moved", "real.db"), join(spot, "link.db"), "file");
      await symlink("moved/real.db", join(spot, "rel-link.db"), "file");
      // 侧车自己也是一条链接（三个侧车和主文件走同两个量函数，都得跟链接）。
      await symlink(join(spot, "moved", "real.db-wal"), join(spot, "link.db-wal"), "file");
      await symlink(join(spot, "nowhere.db"), join(spot, "dangling.db"), "file");
      const paths: DataPath[] = [
        { path: "link.db", kind: "file", note: "" },
        { path: "rel-link.db", kind: "file", note: "" },
        { path: "dangling.db", kind: "file", note: "" },
      ];
      const ran = await run(
        MEASURE_SCRIPT,
        [posix(spot), "3", "file", "link.db", "file", "rel-link.db", "file", "dangling.db"],
        dir(),
      );
      expect(ran.code, ran.stderr).toBe(0);
      const states = toDataStates(
        paths,
        parseMeasureOutput(ran.stdout, () => undefined),
        0,
      );
      const target = {
        state: "present",
        isDir: false,
        size: 10,
        modifiedAt: new Date((EPOCH + 7) * 1000).toISOString(),
      };
      const sidecars = {
        wal: { size: 1, modifiedAt: new Date((EPOCH + 8) * 1000).toISOString() },
        shm: null,
        journal: null,
      };
      // 不带 -L 时量到的是链接自己：大小是目标路径那串字符的长度、时刻是建链接的时刻（审查实测：目标 10 字节，脚本报 52）。
      // 相对目标的那条没建侧车的链接：侧车不在，三个格都是 null。
      expect(states).toEqual([
        { path: "link.db", kind: "file", ...target, sidecars, reason: "" },
        {
          path: "rel-link.db",
          kind: "file",
          ...target,
          sidecars: { wal: null, shm: null, journal: null },
          reason: "",
        },
        {
          path: "dangling.db",
          kind: "file",
          state: "missing",
          isDir: false,
          size: null,
          modifiedAt: "",
          sidecars: { wal: null, shm: null, journal: null },
          reason: "",
        },
      ]);
    },
    60_000,
  );
});
