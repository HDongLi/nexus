// 任务计划「存口令方式」怎么登记的单元测试（T-0070，2026-12-02）。用 Node 自带的测试器，同 trial.test.ts：
//   node --test "tools/server-task-register.test.ts"
// 盖住：口令文件怎么读（不在、空、BOM、UTF-16）、送进 COM 接口前任务 XML 去掉声明、两条登记路各自的样子，
// 以及口令纪律——spawn 的参数里没有口令，口令和任务 XML 只出现在写进标准输入的内容里（子进程换成假的）。
// 不真登记（那要管理员和第二个账户的口令，编排者在真机上验）。
import assert from "node:assert/strict";
import type { ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  bareAccount,
  passwordFile,
  readPasswordFile,
  redact,
  registerPlans,
  stripXmlDeclaration,
} from "./server-task-register.ts";
import { runPlan } from "./server-procs.ts";

const SECRET = "S3cret-hunter2";

/** 假的子进程：记下它被怎么起的、标准输入收到了什么，然后按给的退出码结束。 */
interface Seen {
  executable: string;
  args: readonly string[];
  stdin: string;
}

function fakeSpawn(
  seen: Seen,
  outcome: { code: number | null | "error"; output?: string },
): typeof spawn {
  return ((executable: string, args: readonly string[]) => {
    seen.executable = executable;
    seen.args = args;
    const child = new EventEmitter() as unknown as ChildProcess;
    const pipe = (): EventEmitter & { setEncoding: () => void } =>
      Object.assign(new EventEmitter(), { setEncoding: () => undefined });
    Object.assign(child, {
      stdout: pipe(),
      stderr: pipe(),
      stdin: Object.assign(new EventEmitter(), {
        end: (data?: string | Buffer) => {
          seen.stdin = String(data ?? "");
        },
      }),
      kill: () => true,
    });
    process.nextTick(() => {
      if (outcome.output !== undefined) child.stdout?.emit("data", outcome.output);
      if (outcome.code === "error") child.emit("error", new Error("spawn ENOENT"));
      else child.emit("close", outcome.code);
    });
    return child;
  }) as unknown as typeof spawn;
}

test("口令文件：按账号本身起名；文件不在、是空的、存成 UTF-16 各说一句，都不带文件的内容", async () => {
  assert.equal(bareAccount("WIN-NEXUS\\nexus"), "nexus");
  assert.equal(bareAccount("nexus@corp.example.com"), "nexus");
  assert.equal(bareAccount("nexus"), "nexus");
  const home = join(tmpdir(), "nexus2-home");
  assert.equal(passwordFile(home, "WIN-NEXUS\\nexus"), join(home, "secrets", "nexus.password"));

  const dir = await mkdtemp(join(tmpdir(), "nexus2-secrets-"));
  try {
    const missing = await readPasswordFile(dir, "WIN-NEXUS\\nexus");
    assert.ok(!missing.ok);
    assert.ok(missing.reason.includes(passwordFile(dir, "nexus")), missing.reason);
    assert.match(missing.reason, /没有口令文件/u);

    const file = passwordFile(dir, "nexus");
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, `  ${SECRET}  \r\nsecond line is ignored\r\n`, "utf8");
    const read = await readPasswordFile(dir, "nexus");
    assert.ok(read.ok);
    assert.equal(read.password, SECRET);

    // 记事本带的 BOM 去掉。
    await writeFile(file, `${String.fromCharCode(0xfeff)}${SECRET}\n`, "utf8");
    const bom = await readPasswordFile(dir, "nexus");
    assert.ok(bom.ok);
    assert.equal(bom.password, SECRET);

    await writeFile(file, "   \r\n", "utf8");
    const empty = await readPasswordFile(dir, "nexus");
    assert.ok(!empty.ok);
    assert.match(empty.reason, /第一行是空的/u);

    await writeFile(
      file,
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(SECRET, "utf16le")]),
    );
    const utf16 = await readPasswordFile(dir, "nexus");
    assert.ok(!utf16.ok);
    assert.match(utf16.reason, /UTF-16/u);
    for (const bad of [missing, empty, utf16]) assert.ok(!bad.reason.includes(SECRET));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("任务 XML 送进 COM 接口之前去掉声明、BOM 和首尾空白", () => {
  const body = '<Task version="1.2">\n  <A>任务</A>\n</Task>';
  const declared = `<?xml version="1.0" encoding="UTF-16"?>\n${body}\n`;
  assert.equal(stripXmlDeclaration(declared), body);
  assert.equal(stripXmlDeclaration(`${String.fromCharCode(0xfeff)}${declared}`), body);
  assert.equal(stripXmlDeclaration("<Task/>"), "<Task/>");
});

test("存口令的路：参数里没有口令（脚本里只有任务名和账户），口令和去掉声明的任务 XML 只走标准输入", async () => {
  const xmlText =
    '<?xml version="1.0" encoding="UTF-16"?>\n<Task><LogonType>Password</LogonType></Task>';
  const plans = registerPlans({
    name: "nexus2-api",
    xmlFile: "C:\\nexus2\\tasks\\nexus2-api.xml",
    xmlText,
    user: "WIN-NEXUS\\nexus",
    password: SECRET,
    schtasks: "schtasks.exe",
    powershell: "powershell.exe",
  });
  assert.equal(plans.length, 1);
  const plan = plans[0];
  assert.ok(plan !== undefined);
  assert.equal(plan.executable, "powershell.exe");
  assert.deepEqual(plan.args.slice(0, 5), [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
  ]);
  const script = plan.args.at(-1) ?? "";
  // 脚本是固定的那几步：读标准输入、连任务计划、登记；登录类型 1 = Password，6 = 创建或覆盖。
  assert.ok(script.includes("[Console]::OpenStandardInput().CopyTo($ms)"), script);
  assert.ok(script.includes("-ComObject Schedule.Service"), script);
  assert.ok(
    script.includes(
      "$folder.RegisterTaskDefinition('nexus2-api', $td, 6, 'WIN-NEXUS\\nexus', $p, 1)",
    ),
    script,
  );
  // 真机验证过走不通的两条，脚本里不出现。
  assert.equal(script.includes("Register-ScheduledTask"), false);
  assert.equal(script.includes("schtasks"), false);
  for (const arg of plan.args) assert.equal(arg.includes(SECRET), false);
  // 标准输入：口令一行，后面是去掉声明的 XML。
  assert.equal(plan.stdin, `${SECRET}\n<Task><LogonType>Password</LogonType></Task>\n`);

  // 执行那一步（子进程换成假的）：起的是 PowerShell、参数原样、口令只出现在写进标准输入的内容里。
  const seen: Seen = { executable: "", args: [], stdin: "" };
  const ran = await runPlan(plan, fakeSpawn(seen, { code: 0, output: "registered nexus2-api" }));
  assert.equal(ran.code, 0);
  assert.equal(ran.stdout, "registered nexus2-api");
  assert.equal(seen.executable, "powershell.exe");
  assert.deepEqual(seen.args, plan.args);
  assert.equal(seen.stdin.startsWith(`${SECRET}\n`), true);
  assert.equal(JSON.stringify(seen.args).includes(SECRET), false);
});

test("不存口令的路：只有 schtasks /Create 一个，没有标准输入", () => {
  const plans = registerPlans({
    name: "nexus2-tunnel",
    xmlFile: "C:\\nexus2\\tasks\\nexus2-tunnel.xml",
    xmlText: "<Task/>",
    user: "WIN-NEXUS\\nexus",
    password: undefined,
    schtasks: "schtasks.exe",
    powershell: "powershell.exe",
  });
  assert.equal(plans.length, 1);
  const plan = plans[0];
  assert.ok(plan !== undefined);
  assert.equal(plan.executable, "schtasks.exe");
  assert.deepEqual(plan.args, [
    "/Create",
    "/TN",
    "nexus2-tunnel",
    "/XML",
    "C:\\nexus2\\tasks\\nexus2-tunnel.xml",
    "/F",
  ]);
  assert.equal(plan.stdin, undefined);
});

test("子进程没起来和被结束的，退出码都是 null；输出里混进口令就抹掉", async () => {
  const seen: Seen = { executable: "", args: [], stdin: "" };
  const failed = await runPlan(
    { label: "x", executable: "nope.exe", args: ["a"], stdin: "in" },
    fakeSpawn(seen, { code: "error" }),
  );
  assert.equal(failed.code, null);
  assert.match(failed.stderr, /没跑起来/u);
  assert.equal(seen.stdin, "in");
  const killed = await runPlan(
    { label: "x", executable: "nope.exe", args: [] },
    fakeSpawn(seen, { code: null }),
  );
  assert.equal(killed.code, null);
  assert.equal(redact(`a ${SECRET} b`, SECRET), "a *** b");
  assert.equal(redact("plain", undefined), "plain");
  assert.equal(redact("plain", ""), "plain");
});
