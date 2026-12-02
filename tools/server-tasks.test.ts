// 任务计划的单元测试（T-0070，2026-12-02）。用 Node 自带的测试器，同 trial.test.ts：
//   node --test "tools/server-tasks.test.ts"
// 盖住：两个模板填出来的 XML 关键节点都在、两种登录类型的节点、占位符的转义、账户名的补全、写出的编码、命令行、
// 状态怎么念、stop 之后按什么记号找自己人。存口令方式（口令文件、COM 接口那条路、口令只走标准输入）在
// server-task-register.test.ts。不真注册任务计划（那要管理员，留在真机上验）。
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { needlesFor, withNeedle } from "./server-procs.ts";
import {
  describeResult,
  formatStatus,
  healthUrl,
  parseTaskState,
  STATUS_SCRIPT,
  taskStateScript,
} from "./server-task-status.ts";
import {
  ALL_TASKS,
  DEMAND_TASKS,
  fillTemplate,
  parseTasksArgs,
  qualifiedUser,
  TASKS,
  taskXmlPath,
  TEMPLATE_DIR,
  toUtf16WithBom,
  type LogonType,
  type TaskId,
} from "./server-task-xml.ts";

const values = {
  user: "WIN-NEXUS\\nexus",
  node: "C:\\Program Files\\nodejs\\node.exe",
  app: "C:\\nexus2\\app",
  home: "C:\\nexus2",
  logon: "S4U" as LogonType,
};

async function render(id: TaskId, logon: LogonType = "S4U"): Promise<string> {
  const task = ALL_TASKS.find((candidate) => candidate.id === id);
  assert.ok(task !== undefined);
  const template = await readFile(join(TEMPLATE_DIR, task.template), "utf8");
  return fillTemplate(template, { ...values, logon });
}

// ---- 模板 ----

test("两条任务的 XML：关键节点都在（开机触发器加延迟、S4U、最小权限、不限时长、不并起、失败重启）", async () => {
  for (const task of TASKS) {
    const xml = await render(task.id);
    const where = task.id;
    assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-16"\?>/u, where);
    assert.match(
      xml,
      /<Task version="1\.2" xmlns="http:\/\/schemas\.microsoft\.com\/windows\/2004\/02\/mit\/task">/u,
      where,
    );
    // 触发器只有开机这一个，延迟 30 秒。
    assert.match(
      xml,
      /<Triggers>\s*<BootTrigger>\s*<Delay>PT30S<\/Delay>\s*<\/BootTrigger>\s*<\/Triggers>/u,
      where,
    );
    assert.match(xml, /<UserId>WIN-NEXUS\\nexus<\/UserId>/u, where);
    assert.match(xml, /<LogonType>S4U<\/LogonType>/u, where);
    assert.match(xml, /<RunLevel>LeastPrivilege<\/RunLevel>/u, where);
    assert.match(xml, /<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/u, where);
    assert.match(xml, /<MultipleInstancesPolicy>IgnoreNew<\/MultipleInstancesPolicy>/u, where);
    assert.match(xml, /<RestartOnFailure>\s*<Interval>PT1M<\/Interval>/u, where);
    assert.match(xml, /<DisallowStartIfOnBatteries>false<\/DisallowStartIfOnBatteries>/u, where);
    assert.match(xml, /<StopIfGoingOnBatteries>false<\/StopIfGoingOnBatteries>/u, where);
    assert.match(xml, /<AllowStartOnDemand>true<\/AllowStartOnDemand>/u, where);
    assert.match(xml, /<AllowHardTerminate>true<\/AllowHardTerminate>/u);
    // 动作的 Context 和 Principal 的 id 对得上，不然注册不上。
    assert.match(xml, /<Principal id="Author">/u, where);
    assert.match(xml, /<Actions Context="Author">/u, where);
    assert.ok(xml.includes(`<Command>${values.node}</Command>`), where);
    assert.ok(xml.includes(`<WorkingDirectory>${values.app}</WorkingDirectory>`), where);
    assert.doesNotMatch(xml, /\{\{/u, where);
    // 口令本身从不进任务文件：两种登录类型下都没有 <Password> 节点。
    assert.doesNotMatch(xml, /<Password>/u, where);
  }
});

test("登录类型的节点：缺省 S4U，password 方式是 Password；两个模板都是", async () => {
  for (const task of TASKS) {
    const s4u = await render(task.id, "S4U");
    const password = await render(task.id, "Password");
    assert.match(s4u, /<LogonType>S4U<\/LogonType>/u, task.id);
    assert.doesNotMatch(s4u, /Password</u, task.id);
    assert.match(password, /<LogonType>Password<\/LogonType>/u, task.id);
    assert.doesNotMatch(password, /S4U/u, task.id);
    // 除登录类型那一行，两种方式一个字都不差。
    assert.equal(
      s4u
        .split("\n")
        .filter((line) => !line.includes("LogonType"))
        .join("\n"),
      password
        .split("\n")
        .filter((line) => !line.includes("LogonType"))
        .join("\n"),
    );
  }
});

test("api 的动作是 serve.ts、隧道的是 tunnel.ts，都带 --home；两条任务的名字是 nexus2-api、nexus2-tunnel", async () => {
  const api = await render("api");
  const tunnel = await render("tunnel");
  assert.ok(
    api.includes(`<Arguments>"C:\\nexus2\\app\\tools\\serve.ts" --home "C:\\nexus2"</Arguments>`),
  );
  assert.ok(
    tunnel.includes(
      `<Arguments>"C:\\nexus2\\app\\tools\\tunnel.ts" --home "C:\\nexus2"</Arguments>`,
    ),
  );
  assert.deepEqual(
    TASKS.map((task) => task.name),
    ["nexus2-api", "nexus2-tunnel"],
  );
  assert.equal(taskXmlPath("C:\\nexus2", "api"), join("C:\\nexus2", "tasks", "nexus2-api.xml"));
  assert.equal(
    taskXmlPath("C:\\nexus2", "tunnel"),
    join("C:\\nexus2", "tasks", "nexus2-tunnel.xml"),
  );
});

test("装依赖的那条按需任务：没有触发器、可按需运行、以服务账户跑 server-deps.ts、30 分钟上限", async () => {
  const xml = await render("install");
  assert.match(xml, /<Triggers \/>\s*<Principals>/u);
  assert.match(xml, /<LogonType>S4U<\/LogonType>/u);
  assert.match(xml, /<RunLevel>LeastPrivilege<\/RunLevel>/u);
  assert.match(xml, /<AllowStartOnDemand>true<\/AllowStartOnDemand>/u);
  assert.match(xml, /<ExecutionTimeLimit>PT30M<\/ExecutionTimeLimit>/u);
  assert.match(xml, /<MultipleInstancesPolicy>IgnoreNew<\/MultipleInstancesPolicy>/u);
  assert.ok(
    xml.includes(
      `<Arguments>"C:\\nexus2\\app\\tools\\server-deps.ts" --home "C:\\nexus2"</Arguments>`,
    ),
  );
  assert.doesNotMatch(xml, /\{\{/u);
  assert.doesNotMatch(xml, /<Password>/u);
  assert.deepEqual(
    DEMAND_TASKS.map((task) => task.name),
    ["nexus2-install"],
  );
  assert.deepEqual(
    ALL_TASKS.map((task) => task.id),
    ["api", "tunnel", "install"],
  );
  assert.equal(
    taskXmlPath("C:\\nexus2", "install"),
    join("C:\\nexus2", "tasks", "nexus2-install.xml"),
  );
});

test("占位符的值要转义；填不上的占位符报错，不带着花括号注册", () => {
  const xml = fillTemplate("<UserId>{{USER}}</UserId><Command>{{NODE}}</Command>", {
    ...values,
    user: "A&B<x>",
    node: "a<b>c&d",
  });
  assert.equal(xml, "<UserId>A&amp;B&lt;x&gt;</UserId><Command>a&lt;b&gt;c&amp;d</Command>");
  assert.throws(() => fillTemplate("<A>{{NOPE}}</A>", values), /填不上的占位符：\{\{NOPE\}\}/u);
});

test("账户：只写账号名时补上计算机名，带了 \\ 或 @ 的原样", () => {
  assert.equal(qualifiedUser("nexus", "WIN-NEXUS"), "WIN-NEXUS\\nexus");
  assert.equal(qualifiedUser(".\\nexus", "WIN-NEXUS"), ".\\nexus");
  assert.equal(qualifiedUser("CORP\\zhang", "WIN-NEXUS"), "CORP\\zhang");
  assert.equal(qualifiedUser("zhang@corp.example.com", "WIN-NEXUS"), "zhang@corp.example.com");
});

test("写出的文件是 UTF-16LE 带 BOM，和声明里的 UTF-16 对得上", () => {
  const text = '<?xml version="1.0" encoding="UTF-16"?>\n<Task>任务</Task>';
  const buffer = toUtf16WithBom(text);
  assert.deepEqual([...buffer.subarray(0, 2)], [0xff, 0xfe]);
  assert.equal(buffer.subarray(2).toString("utf16le"), text);
});

// ---- 命令行 ----

test("命令行：五个动作；--home 必给；install 还要 --user；--x=v 和 --x v 两种写法都认", () => {
  // --home 的值会被 resolve 成绝对路径：拿一个在哪个系统上都是绝对路径的目录来比。
  // 写死 `C:\nexus2` 的话，Linux 上它是个相对路径，解析出来多一截当前目录（2026-12-02 持续集成 #68 实弹）。
  const home = join(tmpdir(), "nexus2");
  const parsed = parseTasksArgs(["status", "--home", home]);
  assert.ok(parsed.ok);
  assert.equal(parsed.command, "status");
  assert.equal(parsed.home, home);
  assert.equal("user" in parsed, false);
  const install = parseTasksArgs(["install", `--home=${home}`, "--user", "nexus"]);
  assert.ok(install.ok);
  assert.equal(install.user, "nexus");
  assert.equal("logon" in install, false);
  const password = parseTasksArgs([
    "install",
    "--home",
    home,
    "--user",
    "nexus",
    "--logon",
    "password",
  ]);
  assert.ok(password.ok);
  assert.equal(password.logon, "Password");
  const s4u = parseTasksArgs(["install", "--home", home, "--user", "nexus", "--logon=S4U"]);
  assert.ok(s4u.ok);
  assert.equal(s4u.logon, "S4U");
  const depsArgs = parseTasksArgs(["deps", "--home", home]);
  assert.ok(depsArgs.ok && depsArgs.command === "deps" && depsArgs.home === home);
  const reasons: Record<string, string[]> = {
    缺一个动作: [],
    "缺 --home": ["start"],
    "install 要 --user": ["install", "--home", "x"],
    不认识的参数: ["status", "--home", "x", "--nonsense"],
    只要一个动作: ["start", "stop"],
    "--user 后面要跟一个值": ["install", "--home", "x", "--user", "--home"],
    "--logon 只认 s4u 或 password": ["install", "--home", "x", "--user", "n", "--logon", "smart"],
  };
  for (const [reason, argv] of Object.entries(reasons)) {
    const bad = parseTasksArgs(argv);
    assert.ok(!bad.ok, argv.join(" "));
    assert.ok(bad.reason.startsWith(reason), bad.reason);
  }
});

// ---- 状态 ----

test("状态念成人话：说明码、退出码、失败码；任务不在算缺失", () => {
  const shown = formatStatus(
    "nexus2-api|Running|267009|2026-12-02 13:40:12\r\nnexus2-tunnel|NotFound||\r\n\r\n",
  );
  assert.equal(shown.missing, true);
  assert.deepEqual(shown.lines, [
    "nexus2-api：正在运行；上一次的结果：正在运行（267009）；上一次启动：2026-12-02 13:40:12",
    "nexus2-tunnel：没有这一条任务计划（还没 install）",
  ]);
  const ready = formatStatus("nexus2-api|Ready|267014|\nnoise\n");
  assert.equal(ready.missing, false);
  assert.deepEqual(ready.lines, [
    "nexus2-api：就绪（没在跑：开机触发器到点会起，或者用 start）；上一次的结果：上一次被叫停（267014）",
    "noise",
  ]);
  assert.equal(describeResult("0"), "正常结束（0）");
  assert.equal(describeResult("1"), "退出码 1");
  assert.equal(describeResult("-2147024891"), "失败（-2147024891，0x80070005）");
  assert.equal(describeResult(""), "没有记录");
  assert.equal(describeResult("abc"), "abc");
  // 状态查询走任务计划的 COM 接口，不走 Get-ScheduledTask：后者要先连 CIM，普通账户在这台机器上连不上，
  // 查不到就被念成「没有安装」（2026-12-02 真机实弹）。
  assert.ok(STATUS_SCRIPT.includes("Schedule.Service"));
  assert.ok(!STATUS_SCRIPT.includes("Get-ScheduledTask"));
  for (const task of TASKS) assert.ok(STATUS_SCRIPT.includes(`'${task.name}'`));
  assert.equal(healthUrl(4260), "http://127.0.0.1:4260/api/v1/system/health");
});

test("单条任务的状态脚本：任务名进去、单引号转义、不取时刻；输出念成状态和结果，空的认不出", () => {
  const script = taskStateScript("nexus2-install");
  assert.ok(script.includes("$names = @('nexus2-install')"));
  assert.ok(script.includes("Schedule.Service"));
  assert.ok(!script.includes("LastRunTime"));
  assert.ok(taskStateScript("it's").includes("'it''s'"));
  assert.deepEqual(parseTaskState("nexus2-install|Running|267009|\r\n"), {
    state: "Running",
    result: "267009",
  });
  assert.deepEqual(parseTaskState("nexus2-install|NotFound||"), { state: "NotFound", result: "" });
  assert.equal(parseTaskState(""), undefined);
  assert.equal(parseTaskState("noise"), undefined);
});

// ---- stop 之后找自己人 ----

test("找自己人：记号是本检出的三个路径，有隧道时加上本 home 下的 known_hosts", () => {
  const root = join(tmpdir(), "nexus2", "app");
  const known = join(tmpdir(), "nexus2", "tunnel", "known_hosts");
  assert.deepEqual(needlesFor(root, known), [
    join(root, "tools", "serve.ts"),
    join(root, "apps", "api", "src", "main.ts"),
    join(root, "tools", "tunnel.ts"),
    known,
  ]);
  assert.deepEqual(needlesFor(root, undefined), [
    join(root, "tools", "serve.ts"),
    join(root, "apps", "api", "src", "main.ts"),
    join(root, "tools", "tunnel.ts"),
  ]);
});

test("找自己人：命令行里带着记号的才算；开发模式起的（相对路径）、别的检出的、别的 ssh、名字只像的都不碰", () => {
  const root = join(tmpdir(), "nexus2", "app");
  const other = join(tmpdir(), "other", "app");
  const known = join(tmpdir(), "nexus2", "tunnel", "known_hosts");
  const list = [
    {
      pid: 1,
      commandLine: `"C:\\Program Files\\nodejs\\node.exe" "${join(root, "tools", "serve.ts")}" --home x`,
    },
    { pid: 2, commandLine: `node ${join(root, "apps", "api", "src", "main.ts")}` },
    { pid: 3, commandLine: `node ${join(root, "tools", "tunnel.ts")} --home x` },
    { pid: 4, commandLine: "node src/main.ts" },
    { pid: 5, commandLine: `node ${join(other, "apps", "api", "src", "main.ts")}` },
    {
      pid: 6,
      commandLine: `ssh -N -o UserKnownHostsFile=${known} -R 127.0.0.1:18210:127.0.0.1:4260 edge@gate.example.com -p 22`,
    },
    { pid: 7, commandLine: "ssh user@other.example.com" },
    { pid: 8, commandLine: `node ${join(root, "tools", "serve.ts.bak")}` },
    { pid: 9, commandLine: `node ${root}-copy\\tools\\serve.ts` },
  ];
  const needles = needlesFor(root, known);
  const found = [
    ...new Set(needles.flatMap((needle) => withNeedle(list, needle)).map((one) => one.pid)),
  ];
  assert.deepEqual(found, [1, 2, 3, 6]);
  // Windows 上大小写、斜杠写法都不碍事。
  if (process.platform === "win32") {
    const sloppy = list.map((one) => ({ ...one, commandLine: one.commandLine.toUpperCase() }));
    assert.deepEqual(
      withNeedle(sloppy, join(root, "tools", "serve.ts")).map((one) => one.pid),
      [1],
    );
  }
});
