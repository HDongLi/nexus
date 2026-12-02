// 服务器配置和常驻规矩的单元测试（T-0070，2026-12-02）。用 Node 自带的测试器，同 trial.test.ts：
//   node --test "tools/serve.test.ts"
// 盖住：配置校验（缺项、类型、相对路径、不回显值）、给后端的环境变量表、退避序列、日志轮转、
// 常驻循环（起真进程：自己退了按退避再拉、跑稳了复位、被叫停连子进程一起收）。
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  backendEnv,
  loadServerConfig,
  parseServerArgs,
  serverConfigFile,
  validateServerConfig,
} from "./server-config.ts";
import { openLineLog, rotateLog } from "./server-log.ts";
import { backoffDelayMs, startSupervisor } from "./server-supervisor.ts";
import { isAlive, sleep } from "./trial-procs.ts";

// ---- 配置校验 ----

const home = join(tmpdir(), "nexus2-home");
const elsewhere = join(tmpdir(), "elsewhere");
const minimal = {
  port: 4260,
  publicOrigin: "https://nexus.example.com",
  dataDir: "data",
  projectsRoot: "projects",
  logDir: "logs",
};
const full = {
  ...minimal,
  deployKeyFile: "secrets/deploy-key",
  databaseUrl: "postgres://user:secret@db.example.com/nexus",
  assistants: [{ id: "a", name: "A", command: ["x"] }],
  tunnel: {
    user: "edge",
    host: "gate.example.com",
    port: 2222,
    remotePort: 18210,
    keyFile: "tunnel/id_ed25519",
    knownHostsFile: "tunnel/known_hosts",
  },
};

function problemsOf(raw: unknown): string[] {
  const result = validateServerConfig(raw, home);
  if (result.ok) assert.fail("这一份本来就该不合法");
  return result.problems;
}

test("完整的配置：通过；相对路径按 home 解析成绝对路径，绝对路径原样", () => {
  const result = validateServerConfig(full, home);
  assert.ok(result.ok);
  const config = result.config;
  assert.equal(config.home, home);
  assert.equal(config.port, 4260);
  assert.equal(config.publicOrigin, "https://nexus.example.com");
  assert.equal(config.dataDir, join(home, "data"));
  assert.equal(config.projectsRoot, join(home, "projects"));
  assert.equal(config.logDir, join(home, "logs"));
  assert.equal(config.deployKeyFile, join(home, "secrets", "deploy-key"));
  assert.equal(config.databaseUrl, full.databaseUrl);
  assert.deepEqual(config.assistants, full.assistants);
  assert.equal(config.tunnel?.keyFile, join(home, "tunnel", "id_ed25519"));
  assert.equal(config.tunnel?.knownHostsFile, join(home, "tunnel", "known_hosts"));
  assert.equal(config.tunnel?.remotePort, 18210);
  const absolute = validateServerConfig({ ...minimal, dataDir: elsewhere }, home);
  assert.ok(absolute.ok);
  assert.equal(absolute.config.dataDir, elsewhere);
});

test("只有必填的五项也通过，可省的那些不出现在结果里（不是 undefined，是没有这个键）", () => {
  const result = validateServerConfig(minimal, home);
  assert.ok(result.ok);
  assert.equal("deployKeyFile" in result.config, false);
  assert.equal("databaseUrl" in result.config, false);
  assert.equal("assistants" in result.config, false);
  assert.equal("tunnel" in result.config, false);
  // 主机名大小写、末尾的斜杠和默认端口都收下，回规范形式。
  const casual = validateServerConfig(
    { ...minimal, publicOrigin: "HTTPS://Nexus.Example.com:443/" },
    home,
  );
  assert.ok(casual.ok);
  assert.equal(casual.config.publicOrigin, "https://nexus.example.com");
});

test("缺哪一项说哪一项；五项必填逐个试", () => {
  for (const key of Object.keys(minimal)) {
    const rest = Object.fromEntries(Object.entries(minimal).filter(([name]) => name !== key));
    assert.deepEqual(problemsOf(rest), [`缺少必填的一项：${key}`]);
  }
});

test("类型不对：端口号、地址、路径、可省的各项", () => {
  for (const port of ["4260", 0, 70000, 1.5, null]) {
    const problems = problemsOf({ ...minimal, port });
    assert.equal(problems.length, 1, `port=${String(port)}`);
    assert.match(problems[0] ?? "", /^port：要是 1 到 65535 的整数/u);
  }
  const origins: ReadonlyArray<[unknown, RegExp]> = [
    ["nexus.example.com", /不是合法的地址/u],
    ["ftp://nexus.example.com", /协议只能是 http 或 https/u],
    ["https://user:pw@nexus.example.com", /不能带账号和口令/u],
    ["https://nexus.example.com/nexus", /不能带路径、查询串或片段/u],
    ["https://nexus.example.com?x=1", /不能带路径、查询串或片段/u],
    ["", /publicOrigin：要是一个非空的字符串/u],
    [42, /publicOrigin：要是一个非空的字符串/u],
  ];
  for (const [origin, why] of origins) {
    const problems = problemsOf({ ...minimal, publicOrigin: origin });
    assert.equal(problems.length, 1, String(origin));
    assert.match(problems[0] ?? "", why);
  }
  assert.deepEqual(problemsOf({ ...minimal, dataDir: "   " }), ["dataDir：要是一个非空的字符串"]);
  assert.deepEqual(problemsOf({ ...minimal, logDir: 3 }), ["logDir：要是一个非空的字符串"]);
  assert.deepEqual(problemsOf({ ...minimal, deployKeyFile: "" }), [
    "deployKeyFile：要是一个非空的字符串",
  ]);
  assert.deepEqual(problemsOf({ ...minimal, assistants: "[]" }), [
    "assistants：要是一个数组（方括号括起来的那一种）",
  ]);
  assert.deepEqual(problemsOf({ ...minimal, assistants: [{}, "x", null] }), [
    "assistants：第 2 项不是对象",
    "assistants：第 3 项不是对象",
  ]);
  assert.deepEqual(problemsOf([]), ["server.json 的顶层要是一个对象（花括号括起来的那一种）"]);
});

test("tunnel 段：六项都要是那个样子；账号不带空白、不带 @", () => {
  const tunnel = full.tunnel;
  const { remotePort: _dropped, ...withoutRemote } = tunnel;
  assert.deepEqual(problemsOf({ ...minimal, tunnel: withoutRemote }), [
    "缺少必填的一项：remotePort",
  ]);
  assert.deepEqual(problemsOf({ ...minimal, tunnel: "x" }), [
    "tunnel：要是一个对象（花括号括起来的那一种）",
  ]);
  assert.deepEqual(problemsOf({ ...minimal, tunnel: { ...tunnel, port: "22" } }), [
    "port：要是 1 到 65535 的整数（JSON 里不加引号）",
  ]);
  assert.deepEqual(problemsOf({ ...minimal, tunnel: { ...tunnel, remotePort: 0 } }), [
    "remotePort：要是 1 到 65535 的整数（JSON 里不加引号）",
  ]);
  assert.deepEqual(problemsOf({ ...minimal, tunnel: { ...tunnel, user: "e dge" } }), [
    "tunnel.user：不能带空白",
  ]);
  assert.deepEqual(problemsOf({ ...minimal, tunnel: { ...tunnel, user: "edge@gate" } }), [
    "tunnel.user：只写账号本身，不带 @ 和主机",
  ]);
  assert.deepEqual(problemsOf({ ...minimal, tunnel: { ...tunnel, host: "" } }), [
    "host：要是一个非空的字符串",
  ]);
  assert.deepEqual(problemsOf({ ...minimal, tunnel: { ...tunnel, keyFile: "" } }), [
    "keyFile：要是一个非空的字符串",
  ]);
});

test("不认识的键点名说出来；几处不对一次列全；报错里不回显任何值", () => {
  assert.deepEqual(problemsOf({ ...minimal, tunel: full.tunnel }), [
    "不认识的键：tunel（拼错了？多出来的一项不生效，所以干脆不起）",
  ]);
  assert.deepEqual(problemsOf({ ...minimal, tunnel: { ...full.tunnel, extra: 1 } }), [
    "tunnel 里不认识的键：extra（拼错了？多出来的一项不生效，所以干脆不起）",
  ]);
  const problems = problemsOf({
    ...minimal,
    port: "x",
    publicOrigin: "https://secret.example.com/path",
    databaseUrl: 42,
    nope: "secret",
  });
  assert.equal(problems.length, 4);
  assert.ok(problems.some((problem) => problem.startsWith("databaseUrl")));
  for (const problem of problems) assert.doesNotMatch(problem, /secret/u);
});

test("读文件：不在、不是 JSON、带 BOM、原样读回", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nexus2-config-"));
  try {
    const missing = await loadServerConfig(dir);
    assert.equal(missing.ok, false);
    assert.ok(missing.problems[0]?.includes(serverConfigFile(dir)) ?? false);
    assert.match(missing.problems[0] ?? "", /^没有 /u);

    const file = serverConfigFile(dir);
    await writeFile(file, '{"port": 4260, "databaseUrl": "postgres://u:secret@h/db",,}', "utf8");
    const broken = await loadServerConfig(dir);
    assert.equal(broken.ok, false);
    assert.equal(broken.problems.length, 1);
    assert.match(
      broken.problems[0] ?? "",
      /^server\.json 不是合法的 JSON（第 \d+ 行第 \d+ 列附近）$/u,
    );
    assert.doesNotMatch(broken.problems[0] ?? "", /secret/u);

    await writeFile(file, `\uFEFF${JSON.stringify(full)}`, "utf8");
    const bom = await loadServerConfig(dir);
    assert.ok(bom.ok);
    assert.equal(bom.config.tunnel?.remotePort, 18210);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- 给后端的环境变量 ----

test("环境变量：必设的九项一个不少，可省的给了才给", () => {
  const result = validateServerConfig(full, home);
  assert.ok(result.ok);
  const env = backendEnv(result.config, {});
  assert.deepEqual(env, {
    NODE_ENV: "production",
    HOST: "127.0.0.1",
    PORT: "4260",
    PORT_ATTEMPTS: "1",
    DATA_DIR: join(home, "data"),
    PROJECTS_ROOT: join(home, "projects"),
    LOG_LEVEL: "info",
    PUBLIC_ORIGIN: "https://nexus.example.com",
    DEPLOY_KEY_FILE: join(home, "secrets", "deploy-key"),
    DATABASE_URL: full.databaseUrl,
    ASSISTANTS: JSON.stringify(full.assistants),
  });
  const bare = validateServerConfig(minimal, home);
  assert.ok(bare.ok);
  assert.deepEqual(Object.keys(backendEnv(bare.config, {})).sort(), [
    "DATA_DIR",
    "HOST",
    "LOG_LEVEL",
    "NODE_ENV",
    "PORT",
    "PORT_ATTEMPTS",
    "PROJECTS_ROOT",
    "PUBLIC_ORIGIN",
  ]);
});

test("环境变量：其余的继承下去，列出的这几项以 server.json 为准", () => {
  const result = validateServerConfig(minimal, home);
  assert.ok(result.ok);
  const env = backendEnv(result.config, {
    PATH: "x",
    NODE_ENV: "development",
    PORT: "9999",
    PASSWORD_MIN_LENGTH: "12",
  });
  assert.equal(env.PATH, "x");
  assert.equal(env.PASSWORD_MIN_LENGTH, "12");
  assert.equal(env.NODE_ENV, "production");
  assert.equal(env.PORT, "4260");
  assert.equal(env.PORT_ATTEMPTS, "1");
});

// ---- 命令行 ----

test("命令行：--home 两种写法都认，--print-env 可选，别的都是用法不对", () => {
  const given = join(tmpdir(), "nexus2");
  assert.deepEqual(parseServerArgs(["--home", given], "--print-env"), {
    ok: true,
    home: given,
    print: false,
  });
  const inline = parseServerArgs(["--print-env", `--home=${given}`], "--print-env");
  assert.ok(inline.ok);
  assert.equal(inline.print, true);
  assert.equal(inline.home, given);
  assert.equal(parseServerArgs([], "--print-env").ok, false);
  assert.equal(parseServerArgs(["--home"], "--print-env").ok, false);
  assert.equal(parseServerArgs(["--home", "--print-env"], "--print-env").ok, false);
  assert.equal(parseServerArgs(["--home", "x", "--nonsense"], "--print-env").ok, false);
  // print 的旗子各认各的：tunnel 的是 --print。
  assert.equal(parseServerArgs(["--home", "x", "--print"], "--print-env").ok, false);
  const print = parseServerArgs(["--home", "x", "--print"], "--print");
  assert.ok(print.ok);
  assert.equal(print.print, true);
});

// ---- 退避和常驻 ----

test("退避序列：5 秒起翻倍，60 秒封顶", () => {
  const series = [1, 2, 3, 4, 5, 6, 20].map((failures) => backoffDelayMs(failures) / 1000);
  assert.deepEqual(series, [5, 10, 20, 40, 60, 60, 60]);
});

test("常驻：子进程自己退出就按退避再拉；叫停之后不再拉", async () => {
  let starts = 0;
  const waits: number[] = [];
  const exits: number[] = [];
  const supervisor = startSupervisor({
    start: () => {
      starts += 1;
      return spawn(process.execPath, ["-e", "process.exit(1)"], { stdio: "ignore" });
    },
    afterExit: (info) => {
      exits.push(info.code ?? -1);
      assert.equal(info.spawned, true);
    },
    retryWait: async (ms) => {
      waits.push(ms);
      if (waits.length >= 3) supervisor.stop();
    },
  });
  await supervisor.done;
  // 起了三次：第一次加两次重试；第三次退出后的等待里叫停，不再有第四次。
  assert.equal(starts, 3);
  assert.deepEqual(waits, [5000, 10000, 20000]);
  assert.deepEqual(exits, [1, 1, 1]);
});

test("常驻：拉起后跑稳了（跑满 stableMs），下一次退避从头算", async () => {
  let starts = 0;
  const waits: number[] = [];
  const supervisor = startSupervisor({
    start: () => {
      starts += 1;
      const script = starts <= 2 ? "process.exit(1)" : "setTimeout(() => process.exit(0), 1500)";
      return spawn(process.execPath, ["-e", script], { stdio: "ignore" });
    },
    // 两条线要分开：Windows 上起一个 node 就要 130–310 毫秒，原先 100 对 200 时秒退的被算成跑稳（2026-12-02 实弹）。
    stableMs: 1000,
    retryWait: async (ms) => {
      waits.push(ms);
      if (waits.length >= 3) supervisor.stop();
    },
  });
  await supervisor.done;
  assert.equal(starts, 3);
  // 前两次秒退：5 秒、10 秒；第三次跑满 1000 毫秒才算稳，退避复位，所以又是 5 秒。
  assert.deepEqual(waits, [5000, 10000, 5000]);
});

test("常驻：被叫停时把活着的子进程收掉，done 才兑现", async () => {
  let child: ChildProcess | undefined;
  let starts = 0;
  const supervisor = startSupervisor({
    start: () => {
      starts += 1;
      child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
      });
      return child;
    },
    // Windows 上子进程收不到信号：等 200 毫秒没退，按进程树结束。
    stopGraceMs: 200,
    retryWait: async () => undefined,
  });
  while (child === undefined) await sleep(20);
  const pid = child.pid ?? 0;
  assert.ok(pid > 0);
  assert.equal(await isAlive(pid), true);
  supervisor.stop();
  await supervisor.done;
  assert.equal(await isAlive(pid), false);
  assert.equal(starts, 1);
});

// ---- 日志 ----

test("自己说的话一行一条、带时间；写完关掉读得回来", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nexus2-log-"));
  try {
    const file = join(dir, "serve.log");
    const log = openLineLog(file);
    log.write("第一行");
    log.write("第二行");
    await log.close();
    const lines = (await readFile(file, "utf8")).split("\n").filter((line) => line !== "");
    assert.equal(lines.length, 2);
    assert.match(lines[0] ?? "", /^\d{4}-\d{2}-\d{2}T[\d:.]+Z 第一行$/u);
    assert.match(lines[1] ?? "", /^\d{4}-\d{2}-\d{2}T[\d:.]+Z 第二行$/u);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("轮转：没超不动；超了 .1 往后挪、最老的丢掉、当前的变成 .1", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nexus2-rotate-"));
  try {
    const file = join(dir, "api.log");
    await writeFile(file, "12345", "utf8");
    assert.equal(await rotateLog(file, 10, 2), false);
    await writeFile(join(dir, "api.log.1"), "old1", "utf8");
    await writeFile(join(dir, "api.log.2"), "old2", "utf8");
    assert.equal(await rotateLog(file, 4, 2), true);
    assert.equal(await readFile(join(dir, "api.log.1"), "utf8"), "12345");
    await assert.rejects(stat(file));
    await assert.rejects(stat(join(dir, "api.log.3")));
    // 再转一次：只剩 .1、.2 两档，.2 是上一轮的 .1。
    await writeFile(file, "678", "utf8");
    assert.equal(await rotateLog(file, 2, 2), true);
    assert.equal(await readFile(join(dir, "api.log.1"), "utf8"), "678");
    assert.equal(await readFile(join(dir, "api.log.2"), "utf8"), "12345");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
