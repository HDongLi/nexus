// 试用启动器纯函数的单元测试（T-0057，2026-11-30）。用 Node 自带的测试器，不为工具层再引一个测试框架：
//   node --test "tools/trial*.test.ts"
// 盖住四样：口令的字母表和长度、首次与否（记录文件）、模式的判定、dev.ts 地址的解析。
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseCommand, resolveDataDir, resolveProjectsRoot } from "./trial-cli.ts";
import { DEMO_VERSION, demoFiles } from "./trial-demo.ts";
import {
  chooseMode,
  defaultAssistants,
  demoKeyFile,
  launchEnv,
  type ModeChoice,
} from "./trial-mode.ts";
import {
  banner,
  browserCommand,
  firstRunSentence,
  pageUrlOf,
  parseDevLine,
} from "./trial-output.ts";
import { PASSWORD_ALPHABET, randomPassword } from "./trial-password.ts";
import {
  isFirstRun,
  parseRecord,
  readRecord,
  recordFile,
  seedDone,
  isRunning,
  markStopped,
  withStopRequested,
  writeRecord,
  type TrialRecord,
} from "./trial-record.ts";
import type { ProcessInfo } from "./trial-procs.ts";
import { allFree, judgePort } from "./trial-stop.ts";

// ---- 停止器的核对（只收自己人） ----

const root = join(tmpdir(), "wt-demo");

test("核对：命令行里带本仓路径的是自己人；父亲是核对过的启动器的也是；别的都不动", () => {
  const known = new Map<number, ProcessInfo>([
    [10, { pid: 10, parentPid: 5, commandLine: `node ${join(root, "tools", "dev.ts")}` }],
    [11, { pid: 11, parentPid: 10, commandLine: "node src/main.ts" }],
    [
      12,
      {
        pid: 12,
        parentPid: 10,
        commandLine: `node ${join(root, "node_modules", ".pnpm", "vite@8", "node_modules", "vite", "bin", "vite.js")}`,
      },
    ],
    // 进程号被别的程序复用了：父亲还是那个号，但它已经不是一个 node。
    [13, { pid: 13, parentPid: 10, commandLine: "node src/main.ts" }],
  ]);
  const good = judgePort(4260, [11, 12], known, root, 10);
  assert.deepEqual(good.ours, [11, 12]);
  assert.deepEqual(good.others, []);
  // 启动器自己先要核对得过：记录里的启动器进程号换成 99（不在表里），后端就认不出来了，页面的还认得出。
  const launcherGone = judgePort(4260, [11, 12], known, root, 99);
  assert.deepEqual(launcherGone.ours, [12]);
  assert.deepEqual(launcherGone.others, [11]);
  // 端口上是别的程序（命令行里没有本仓的路径，父亲也不是启动器）。
  const stranger = new Map<number, ProcessInfo>([
    [13, { pid: 13, parentPid: 1, commandLine: "node C:/elsewhere/app.js" }],
  ]);
  assert.deepEqual(judgePort(4261, [13], stranger, root, 10), {
    port: 4261,
    ours: [],
    others: [13],
  });
  const none = judgePort(4262, [], known, root, 10);
  assert.deepEqual(none, { port: 4262, ours: [], others: [] });
});

test("两个端口都空了才算停干净", () => {
  const verdicts = [
    { port: 4260, ours: [], others: [] },
    { port: 4261, ours: [], others: [] },
  ];
  assert.equal(
    allFree(
      verdicts,
      new Map([
        [4260, true],
        [4261, true],
      ]),
    ),
    true,
  );
  assert.equal(
    allFree(
      verdicts,
      new Map([
        [4260, true],
        [4261, false],
      ]),
    ),
    false,
  );
  assert.equal(allFree(verdicts, new Map([[4260, true]])), false);
});

// ---- 口令 ----

test("口令：12 位，只用字母表里的字符，不含容易看错的 0 O 1 l I", () => {
  const seen = new Set<string>();
  let letters = 0;
  let digits = 0;
  for (let i = 0; i < 200; i++) {
    const password = randomPassword();
    assert.equal(password.length, 12);
    assert.doesNotMatch(password, /[0O1lI]/u);
    for (const ch of password) assert.ok(PASSWORD_ALPHABET.includes(ch), `字母表里没有 ${ch}`);
    if (/[A-Za-z]/u.test(password)) letters += 1;
    if (/[0-9]/u.test(password)) digits += 1;
    seen.add(password);
  }
  // 随机性：两百次没有一次重复；字母和数字都出现过（不是只从一小段里取）。
  assert.equal(seen.size, 200);
  assert.ok(letters > 150 && digits > 150);
  assert.equal(new Set(PASSWORD_ALPHABET).size, 57);
});

// ---- 模式 ----

const home = join(tmpdir(), "home");
const dataDir = join(tmpdir(), "data");
const base = { PATH: "x" } satisfies NodeJS.ProcessEnv;
const assistants = defaultAssistants("node", "/repo/modules/sessions/testing/fake-assistant.ts");

function envOf(choice: ModeChoice, own: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return launchEnv({ ...base, ...own }, choice, { dataDir, assistants });
}

test("钥匙在用户目录：真机模式，只补 DEPLOY_KEY_FILE，不设 SERVERS_EXECUTOR", () => {
  const choice = chooseMode({ keyExists: true, homeDir: home, env: {}, dataDir });
  assert.equal(choice.mode, "real");
  assert.deepEqual(choice.env, { DEPLOY_KEY_FILE: join(home, ".nexus2", "deploy-key") });
  assert.match(choice.note, /真机模式/u);
  const env = envOf(choice);
  assert.equal(env.SERVERS_EXECUTOR, undefined);
  assert.equal(env.DEPLOY_KEY_FILE, join(home, ".nexus2", "deploy-key"));
  assert.equal(env.DATA_DIR, dataDir);
  assert.equal(env.PATH, "x");
});

test("钥匙不在：演示模式，假执行器加数据目录里那把演示钥匙", () => {
  const choice = chooseMode({ keyExists: false, homeDir: home, env: {}, dataDir });
  assert.equal(choice.mode, "demo");
  assert.deepEqual(choice.env, { SERVERS_EXECUTOR: "fake", DEPLOY_KEY_FILE: demoKeyFile(dataDir) });
  assert.match(choice.note, /演示模式/u);
  assert.equal(demoKeyFile(dataDir), join(dataDir, "trial-deploy-key"));
  const env = envOf(choice);
  assert.equal(env.SERVERS_EXECUTOR, "fake");
  assert.equal(env.DEPLOY_KEY_FILE, join(dataDir, "trial-deploy-key"));
});

test("用户自己设了其中一项：原样传下去、不覆盖，哪怕钥匙也在用户目录", () => {
  const onlyExecutor = chooseMode({
    keyExists: true,
    homeDir: home,
    env: { SERVERS_EXECUTOR: "fake" },
    dataDir,
  });
  assert.equal(onlyExecutor.mode, "custom");
  assert.deepEqual(onlyExecutor.env, {});
  const env = envOf(onlyExecutor, { SERVERS_EXECUTOR: "fake" });
  assert.equal(env.SERVERS_EXECUTOR, "fake");
  assert.equal(env.DEPLOY_KEY_FILE, undefined);

  const ownKey = join(tmpdir(), "my-key");
  const onlyKey = chooseMode({
    keyExists: false,
    homeDir: home,
    env: { DEPLOY_KEY_FILE: ownKey },
    dataDir,
  });
  assert.equal(onlyKey.mode, "custom");
  const env2 = envOf(onlyKey, { DEPLOY_KEY_FILE: ownKey });
  assert.equal(env2.DEPLOY_KEY_FILE, ownKey);
  assert.equal(env2.SERVERS_EXECUTOR, undefined);
});

test("环境里留空的那两项按没设处理（同配置的口径）", () => {
  const choice = chooseMode({
    keyExists: false,
    homeDir: home,
    env: { SERVERS_EXECUTOR: "", DEPLOY_KEY_FILE: "" },
    dataDir,
  });
  assert.equal(choice.mode, "demo");
});

test("ASSISTANTS：用户设了原样带过去，没设才补内置的演示助手", () => {
  const choice = chooseMode({ keyExists: false, homeDir: home, env: {}, dataDir });
  assert.equal(envOf(choice).ASSISTANTS, assistants);
  const mine = JSON.stringify([{ id: "x", name: "x", command: ["x"] }]);
  assert.equal(envOf(choice, { ASSISTANTS: mine }).ASSISTANTS, mine);
  const parsed = JSON.parse(assistants) as { id: string; command: string[]; env: object }[];
  assert.equal(parsed[0]?.id, "fake");
  assert.equal(parsed[0]?.command[0], "node");
  assert.deepEqual(parsed[0]?.env, { FAKE_TASK_MODE: "1" });
});

// ---- 记录文件 ----

const full: TrialRecord = {
  version: 1,
  admin: { username: "admin", createdAt: "2026-11-30T10:00:00.000Z" },
  seed: { at: "2026-11-30T10:00:05.000Z", ok: true, failed: [] },
  running: {
    apiPort: 4260,
    webPort: 4261,
    apiPid: 100,
    webPid: 101,
    launcherPid: 99,
    startedAt: "2026-11-30T10:00:00.000Z",
  },
};

test("记录文件：完整的读回来一样，多出来的键丢掉", () => {
  const parsed = parseRecord(JSON.stringify({ ...full, extra: 1 }));
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.value, full);
});

test("记录文件：不合形的都认出来", () => {
  const bad = (text: string, why: string): void => {
    const parsed = parseRecord(text);
    assert.equal(parsed.ok, false, why);
  };
  bad("not json", "不是 JSON");
  bad("[]", "数组");
  bad(JSON.stringify({ version: 2 }), "版本不对");
  bad(JSON.stringify({ ...full, running: { ...full.running, apiPort: 70000 } }), "端口越界");
  bad(JSON.stringify({ ...full, running: { ...full.running, webPid: -1 } }), "进程号是负数");
  bad(
    JSON.stringify({ ...full, running: { ...full.running, stopRequested: "yes" } }),
    "stopRequested 不是布尔",
  );
  const marked = parseRecord(
    JSON.stringify({ ...full, running: { ...full.running, stopRequested: true } }),
  );
  assert.ok(marked.ok);
  assert.equal(marked.value.running?.stopRequested, true);
  bad(JSON.stringify({ ...full, seed: { at: "x", ok: 1, failed: [] } }), "seed 不合形");
  bad(JSON.stringify({ ...full, admin: { username: 1 } }), "admin 不合形");
  const minimal = parseRecord(JSON.stringify({ version: 1 }));
  assert.ok(minimal.ok);
  assert.deepEqual(minimal.value, { version: 1 });
});

test("首次与否：记录里没有 admin 那一节才是首次；停了之后 running 留着、只记上停下的时刻", () => {
  assert.equal(isFirstRun({ version: 1 }), true);
  assert.equal(isFirstRun(full), false);
  assert.equal(seedDone({ version: 1 }), false);
  assert.equal(seedDone(full), true);
  assert.equal(isRunning({ version: 1 }), false);
  assert.equal(isRunning(full), true);
  const stopped = markStopped(full, "2026-11-30T12:00:00.000Z");
  assert.equal(isRunning(stopped), false);
  // 端口和进程号还在：重置口令那一头拿上一次的端口当「服务还在不在」的证据。
  assert.deepEqual(stopped.running, { ...full.running, stoppedAt: "2026-11-30T12:00:00.000Z" });
  assert.deepEqual(stopped.admin, full.admin);
  assert.deepEqual(stopped.seed, full.seed);
  assert.deepEqual(markStopped({ version: 1 }, "2026-11-30T12:00:00.000Z"), { version: 1 });
  const parsed = parseRecord(JSON.stringify(stopped));
  assert.ok(parsed.ok);
  assert.equal(parsed.value.running?.stoppedAt, "2026-11-30T12:00:00.000Z");
});

test("停止器动手前留记号：启动器靠它分清「被停的」和「自己倒的」；没在跑时什么都不改", () => {
  const marked = withStopRequested(full);
  assert.equal(marked.running?.stopRequested, true);
  assert.deepEqual(withStopRequested({ version: 1 }), { version: 1 });
});

test("记录文件：写进去再读出来一样；文件不在就是空记录", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nexus-trial-record-"));
  try {
    const empty = await readRecord(dir);
    assert.ok(empty.ok);
    assert.deepEqual(empty.value, { version: 1 });
    await writeRecord(dir, full);
    assert.deepEqual(JSON.parse(await readFile(recordFile(dir), "utf8")) as unknown, full);
    const back = await readRecord(dir);
    assert.ok(back.ok);
    assert.deepEqual(back.value, full);
    // 记录里不许有口令这类东西：写进去的只有上面那几个键。
    const text = await readFile(recordFile(dir), "utf8");
    assert.doesNotMatch(text, /password|口令/iu);
    await writeFile(recordFile(dir), "{broken", "utf8");
    const broken = await readRecord(dir);
    assert.equal(broken.ok, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- dev.ts 的地址 ----

test("认 dev.ts 打印的两行地址，别的行不认", () => {
  const api = parseDevLine("  后端  http://127.0.0.1:4260    （健康探测 /api/v1/system/health）");
  assert.ok(api);
  assert.equal(api.kind, "api");
  assert.equal(api.url.port, "4260");
  const web = parseDevLine("  页面  http://127.0.0.1:4261");
  assert.ok(web);
  assert.equal(web.kind, "web");
  assert.equal(web.url.href, "http://127.0.0.1:4261/");
  assert.equal(parseDevLine('{"level":30,"msg":"listening","port":4260}'), undefined);
  assert.equal(parseDevLine("  按 Ctrl+C，两个一起停"), undefined);
  assert.equal(
    pageUrlOf(["  后端  http://127.0.0.1:4260", "noise", "  页面  http://127.0.0.1:4261"]),
    "http://127.0.0.1:4261/",
  );
  assert.equal(pageUrlOf(["  后端  http://127.0.0.1:4260"]), undefined);
});

test("窗口里的大字带着页面地址；首次那一句带着口令和界面上菜单项的原话", () => {
  const text = banner("http://127.0.0.1:4261/", ["关掉这个窗口，或者按 Ctrl+C，服务一起停。"]);
  assert.match(text, /http:\/\/127\.0\.0\.1:4261\//u);
  assert.ok(text.split("\n").every((line) => line.length <= 80));
  const sentence = firstRunSentence("abcdefgh2345", "admin");
  assert.match(sentence, /账号 admin，口令 abcdefgh2345/u);
  assert.match(sentence, /修改口令/u);
  assert.match(sentence, /只显示这一次/u);
});

test("打开浏览器的命令：三个系统各一条，Windows 的带一个空的窗口标题", () => {
  const url = "http://127.0.0.1:4261/";
  assert.deepEqual(browserCommand("win32", url), ["cmd", ["/c", "start", "", url]]);
  assert.deepEqual(browserCommand("darwin", url), ["open", [url]]);
  assert.deepEqual(browserCommand("linux", url), ["xdg-open", [url]]);
});

// ---- 命令行和路径 ----

test("命令行：不带参数就是起服务，带不带 -- 都认，别的都是用法不对", () => {
  assert.deepEqual(parseCommand([]), { ok: true, command: "start" });
  assert.deepEqual(parseCommand(["start"]), { ok: true, command: "start" });
  for (const word of ["--stop", "stop"])
    assert.deepEqual(parseCommand([word]), { ok: true, command: "stop" });
  assert.deepEqual(parseCommand(["--reset-password"]), { ok: true, command: "reset-password" });
  assert.deepEqual(parseCommand(["--dry-run"]), { ok: true, command: "dry-run" });
  assert.equal(parseCommand(["--stop", "--dry-run"]).ok, false);
  assert.equal(parseCommand(["--nonsense"]).ok, false);
});

test("数据目录：不设就是 apps/api/.data，设了按 apps/api 算并回绝对路径；裸仓的根缺省在数据目录下", () => {
  const root = join(tmpdir(), "repo");
  assert.equal(resolveDataDir({}, root), join(root, "apps", "api", ".data"));
  assert.equal(resolveDataDir({ DATA_DIR: "" }, root), join(root, "apps", "api", ".data"));
  assert.equal(
    resolveDataDir({ DATA_DIR: "trial-data" }, root),
    join(root, "apps", "api", "trial-data"),
  );
  const dataDir = join(tmpdir(), "trial-data");
  assert.equal(resolveProjectsRoot({}, dataDir, root), join(dataDir, "projects"));
  assert.equal(
    resolveProjectsRoot({ PROJECTS_ROOT: "repos" }, dataDir, root),
    join(root, "apps", "api", "repos"),
  );
});

// ---- 演示工程 ----

test("演示工程的声明和任务卡上写的一字不差；健康文件的版本和页面上的版本一致", () => {
  const files = demoFiles();
  assert.equal(
    files["nexus.deploy.json"],
    '{"start":"python3 -m http.server 18080 --bind 127.0.0.1 --directory site","port":18080,"healthPath":"/health.json"}' +
      String.fromCharCode(10),
  );
  const declaration = JSON.parse(files["nexus.deploy.json"] ?? "{}") as Record<string, unknown>;
  assert.deepEqual(Object.keys(declaration).sort(), ["healthPath", "port", "start"]);
  assert.equal(declaration.port, 18080);
  assert.deepEqual(JSON.parse(files["site/health.json"] ?? "{}"), { version: DEMO_VERSION });
  assert.ok((files["site/index.html"] ?? "").includes(`版本 ${DEMO_VERSION}`));
  assert.ok((files["README.md"] ?? "").includes("health.json"));
  assert.ok((files["README.md"] ?? "").includes(DEMO_VERSION));
});
