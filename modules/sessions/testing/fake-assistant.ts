/**
 * 假助手（规格 A-27）：一个脚本，按平台认的 NDJSON 线协议说话，行为可控，给集成测试和端到端用。
 * 平台向标准输入一行一个命令（resume / message / interrupt）；它向标准输出一行一个事件
 * （ready / turn_start / text / thinking / tool_call / tool_result / turn_end）。
 *
 * 行为用环境变量拨：
 *   FAKE_READY_DELAY   就绪前等多少毫秒（缺省 0）
 *   FAKE_NEVER_READY   设了就永远不报就绪（A-14 的启动超时）
 *   FAKE_MODE          echo（缺省：每条消息回一段原话）| long_turn（回合挂 30 秒，收到 interrupt 才收尾）
 *                      | self_exit（第一条消息处理到一半自己退出，退出码 7）| silent（收了消息不吭声）
 *   FAKE_REPORT_ENV    设了就在就绪后交一段环境变量「名字」的清单（A-26 的验收）
 *   FAKE_REPORT_ENV_NAME  <变量名>：就绪后只报这一个环境变量在不在（一行短的；给「试一下」验按名字透传用，2026-12-02）
 *   FAKE_RESUME_ECHO   设了就把收到的续接标识原样交回一段（A-20 的验收）
 *   FAKE_IGNORE_TERM   设了就不理会退出请求（POSIX；Windows 的终止无从商量）
 *   FAKE_TASK_MODE     =1 开任务模式（2026-11-29 第 5 片加盖，设计 05「会话模块要加的几样」第 9 条），见下
 *
 * 任务模式给队列（第 5 片）的集成测试与端到端用，缺省关着——第 4 片的测试环境里没有这个变量，行为逐字不变。
 * 开着的时候消息里带暗号才照办，不带照旧回声：端到端全程只有一个助手配置，主会话里人和代理的对话靠这个照旧回声。
 *   FAKE_COMMIT    在工作目录里写一个文件并提交一次（身份显式给、不签名：代理的环境里没有开发机的 git 配置可依赖）。
 *                   文件同名同内容、git 没东西可提交时（上一次的提交已经合入默认分支）退一步交一个空提交，回执照旧
 *                   （2026-11-30 T-0042；旧版这时交 failed，一个工程只经得起一条提交任务）
 *   FAKE_BLOCKED   交 blocked 回执；再带 FAKE_ASK 就加一个 ask（要人裁决的事）
 *   FAKE_FAILED    交 failed 回执
 *   FAKE_ASK       给 blocked 回执加一个 ask；单独出现也算暗号，交一份不带 ask 的 done（「只交 done 不提交」的场景）
 *   FAKE_PLATFORM  回执的受众是 platform（给平台的），缺省是 user（2026-12-04 T-0097 加，规格 A-81 的走查要「只交 platform」）
 *   FAKE_TEXT      回执带一段固定的全文 text（2026-12-04 T-0097 加，规格 A-82、A-90 的走查要「点开看全文」）
 *   都不是 blocked 也不是 failed 就交 done；FAKE_COMMIT 和别的暗号可以同带（提交一次再交 failed/blocked）。
 *   两个新暗号只增：消息里不带它们时回执的形状一个字不变（第 5 片的既有用例全绿就是证据）。
 * 回执照平台的说明交（设计 05「派发」里那段常量说的四件事）：POST 到它环境里 NEXUS_API_BASE 的
 * /api/v1/receipts，带 NEXUS_SESSION_CREDENTIAL。交不上去不崩：往轨迹里说一声原因，等回执的测试看得到。
 * 回执在一轮结束（turn_end）之后才交：平台的「不在处理中」判在合入之前（规格 Q-23）。
 *
 * echo 只回命令的 text 字段（2026-11-29 修订，审查 D-01）：平台把附件放在命令的结构化字段里，正文只带
 * 人的话；echo 把收到的附件**名字**（不报路径）回成一段「收到 N 个附件：…」，给 A-42 的集成观测当
 * 不泄密的证据——回显路径会把服务器路径带进轨迹（A-06/A-74 被穿）。
 *
 * 只 import Node 的内建模块：脚本要能被 `node <本文件>` 直接跑（Node 24 直接运行 .ts）。调用一律异步，
 * 不用 *Sync（闸 blocking 扫 modules/**，fake-assistant 也在请求路径的巡查范围内）。
 */

import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

interface IncomingCommand {
  type?: string;
  text?: unknown;
  contextId?: unknown;
  attachments?: unknown;
}

interface OutgoingEvent {
  type: string;
  text?: string;
  tool?: string;
  callId?: string;
}

const READY_DELAY = Number(process.env.FAKE_READY_DELAY ?? "0");
const NEVER_READY = process.env.FAKE_NEVER_READY === "1";
const MODE = process.env.FAKE_MODE ?? "echo";
const REPORT_ENV = process.env.FAKE_REPORT_ENV === "1";
const RESUME_ECHO = process.env.FAKE_RESUME_ECHO === "1";
const IGNORE_TERM = process.env.FAKE_IGNORE_TERM === "1";
const TASK_MODE = process.env.FAKE_TASK_MODE === "1";

let ready = false;
let turnOpen = false;
let messagesSeen = 0;
let commits = 0;

/** 消息里带了哪些暗号（任务模式）。platform、fullText 是 2026-12-04（T-0097）只增的两个。 */
interface TaskSignal {
  commit: boolean;
  blocked: boolean;
  failed: boolean;
  ask: boolean;
  platform: boolean;
  fullText: boolean;
}

/** 带了任一暗号才回它；一个都没有回 undefined——照旧回声。 */
function taskSignalOf(text: string): TaskSignal | undefined {
  const signal: TaskSignal = {
    commit: text.includes("FAKE_COMMIT"),
    blocked: text.includes("FAKE_BLOCKED"),
    failed: text.includes("FAKE_FAILED"),
    ask: text.includes("FAKE_ASK"),
    platform: text.includes("FAKE_PLATFORM"),
    fullText: text.includes("FAKE_TEXT"),
  };
  return signal.commit ||
    signal.blocked ||
    signal.failed ||
    signal.ask ||
    signal.platform ||
    signal.fullText
    ? signal
    : undefined;
}

/** 受阻时要人裁决的那一件事：标题、不少于两个选项、键（规格 A-61 的形状）。 */
const ASK = { key: "next", title: "下一步怎么走", options: ["按原计划继续", "换个思路重来"] };

/** FAKE_TEXT 带的那段全文：固定的一段，不带路径、不带凭据（回执出方向也过检查件，A-30）。 */
const FULL_TEXT =
  "假助手附的一段全文：任务里改了哪两个文件、跑过什么、还有什么没做，都写在这一段里。";

/**
 * git 说「没有东西可提交」的那句话在 stdout（stderr 是空的），各版本、各情形的措辞有出入，三种都认。
 * 2026-11-30（T-0042，第 5 片审查移交项 3）。
 */
const NOTHING_TO_COMMIT = /nothing to commit|nothing added to commit|no changes added to commit/;

function saysNothingToCommit(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "stdout" in err &&
    typeof err.stdout === "string" &&
    NOTHING_TO_COMMIT.test(err.stdout)
  );
}

/**
 * 在工作目录里写一个文件并提交一次。失败抛错（调用方把回执交成 failed，原因写 stderr）。
 * 文件名和内容不随工程变（计数每个进程从 1 起）：上一次的提交已经合入默认分支之后再写，就是同名同内容、
 * git 没东西可提交。这时退一步交一个空提交（2026-11-30，T-0042）：分支上有提交可合、回执照旧；
 * 空提交永远不撞 add/add 冲突——「内容加标记」那个办法在同一个基线上两个沙盒各提交一次时第二次合入会撞。
 */
async function commitOnce(): Promise<string> {
  commits += 1;
  const name = `fake-commit-${String(commits)}.txt`;
  await writeFile(join(process.cwd(), name), `fake assistant commit ${String(commits)}\n`, "utf8");
  const identity = [
    "-c",
    "user.name=fake-assistant",
    "-c",
    "user.email=fake-assistant@localhost",
    "-c",
    "commit.gpgsign=false",
  ];
  const message = `fake assistant: ${name}`;
  await git([...identity, "add", "-A"]);
  try {
    await git([...identity, "commit", "-q", "-m", message]);
  } catch (err) {
    // 别的失败照旧抛。
    if (!saysNothingToCommit(err)) throw err;
    process.stderr.write(`fake-assistant: 没东西可提交，交了一个空提交：${name}\n`);
    await git([...identity, "commit", "-q", "--allow-empty", "-m", message]);
  }
  return name;
}

function git(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd: process.cwd(), windowsHide: true }, (err, stdout, stderr) => {
      // 带上 stdout：调用方认「没东西可提交」要读它。report 永远不放这段（见 runTask）。
      if (err) reject(Object.assign(new Error((stderr || err.message).trim()), { stdout }));
      else resolve();
    });
  });
}

/** 一段文字的首行、至多 limit 个码点（回执的 report 上限 200，规格 A-61）。 */
function firstLineOf(value: unknown, limit: number): string {
  return [...(String(value).split("\n")[0] ?? "")].slice(0, limit).join("");
}

type ReceiptStatus = "done" | "blocked" | "failed";

/** 照办一个暗号：开一轮、该做的做、交一段话、报结束本轮、再交回执。 */
async function runTask(signal: TaskSignal): Promise<void> {
  startTurn();
  let status: ReceiptStatus = signal.blocked ? "blocked" : signal.failed ? "failed" : "done";
  let report = "";
  let commitFailed = false;
  if (signal.commit) {
    try {
      report = `已提交 ${await commitOnce()}。`;
    } catch (err) {
      // 提交没成也是「失败都要交回执」。原因不进 report：git 的报错常带工作树的路径，report 会进轨迹
      // （A-06、A-74 的红线）；细节写到 stderr——平台只消费不掉，手工跑这个脚本时看得到。
      commitFailed = true;
      status = "failed";
      report = "提交没有成。";
      process.stderr.write(`fake-assistant: 提交失败：${String(err)}\n`);
    }
  }
  if (!commitFailed) {
    report +=
      status === "blocked"
        ? "受阻，需要人裁决。"
        : status === "failed"
          ? "任务失败。"
          : signal.commit
            ? "任务做完。"
            : "任务做完，分支上没有改动。";
  }
  send({ type: "text", text: report });
  endTurn();
  await postReceipt({
    status,
    report,
    ...(signal.ask && status === "blocked" ? { asks: [ASK] } : {}),
    // 两个新暗号（2026-12-04 T-0097）：不带时这两个键不出现，回执的形状和以前一字不差（受众缺省是 user）。
    ...(signal.platform ? { audience: "platform" } : {}),
    ...(signal.fullText ? { text: FULL_TEXT } : {}),
  });
}

/** 回执照平台的说明交：POST 到 NEXUS_API_BASE 的 /api/v1/receipts，带会话凭据。 */
async function postReceipt(body: Record<string, unknown>): Promise<void> {
  const base = process.env.NEXUS_API_BASE ?? "";
  const credential = process.env.NEXUS_SESSION_CREDENTIAL ?? "";
  try {
    const res = await fetch(`${base}/api/v1/receipts`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${credential}` },
      body: JSON.stringify(body),
    });
    await res.text();
    if (!res.ok) send({ type: "text", text: `回执没有交上去：HTTP ${String(res.status)}` });
  } catch (err) {
    // 不带凭据的值：这段会进轨迹（A-68）。
    send({ type: "text", text: `回执没有交上去：${firstLineOf(err, 160)}` });
  }
}

function send(event: OutgoingEvent): void {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

function startTurn(): void {
  if (turnOpen) return;
  turnOpen = true;
  send({ type: "turn_start" });
}

function endTurn(): void {
  if (!turnOpen) return;
  turnOpen = false;
  send({ type: "turn_end" });
}

function becomeReady(): void {
  if (ready) return;
  ready = true;
  send({ type: "ready" });
  if (REPORT_ENV) {
    // 只报名字，不报值：这段会进轨迹，值里面有凭据（A-26 的验收只认名字）。
    const names = Object.keys(process.env).sort();
    send({ type: "text", text: `环境变量名：\n${names.join("\n")}` });
  }
  // FAKE_REPORT_ENV_NAME=<变量名>（2026-12-02 T-0067，给「试一下」用）：只报这一个在不在，一行短的。
  // 试一下的回话至多留 200 个码点，整张名单放不下；按名字透传的验收要的是「那个名字到了子进程」。
  const probeName = process.env.FAKE_REPORT_ENV_NAME;
  if (probeName !== undefined && probeName !== "") {
    send({
      type: "text",
      text: `环境变量 ${probeName}：${process.env[probeName] === undefined ? "无" : "有"}`,
    });
  }
}

function handleCommand(command: IncomingCommand): void {
  if (command.type === "resume") {
    if (RESUME_ECHO) send({ type: "text", text: `续接标识：${String(command.contextId)}` });
    return;
  }
  if (command.type === "interrupt") {
    endTurn();
    return;
  }
  if (command.type !== "message") return;
  messagesSeen += 1;
  if (MODE === "silent") return;
  // 附件在结构化字段里（D-01）：只报名字，不报路径——这段会进轨迹，路径是 A-06 的红线。
  const attachments = Array.isArray(command.attachments) ? command.attachments : [];
  const names = attachments
    .map((attachment) =>
      typeof attachment === "object" && attachment !== null && "name" in attachment
        ? String((attachment as { name: unknown }).name)
        : "",
    )
    .filter((name) => name !== "");
  if (names.length > 0) {
    send({ type: "text", text: `收到 ${String(names.length)} 个附件：${names.join("、")}` });
  }
  if (MODE === "self_exit") {
    // 处理到一半自己退出（A-21）：报了开始、交了一段，然后进程没了，退出码 7。
    startTurn();
    send({ type: "text", text: String(command.text ?? "") });
    process.exit(7);
  }
  if (MODE === "long_turn") {
    // 一个 30 秒的长回合（A-18 的打断对象）：收到 interrupt 才收尾。
    startTurn();
    return;
  }
  // 任务模式（2026-11-29 第 5 片加盖）：带暗号的照办，不带的落到下面照旧回声。
  if (TASK_MODE) {
    const signal = taskSignalOf(String(command.text ?? ""));
    if (signal !== undefined) {
      void runTask(signal);
      return;
    }
  }
  startTurn();
  const text = String(command.text ?? "");
  // FAKE_LONG_ECHO=1：把原话重复到 40000 码点以上再交回，给条目截断（A-35）当靶子。
  if (process.env["FAKE_LONG_ECHO"] === "1" && text !== "") {
    const repeats = Math.max(1, Math.ceil(40_000 / Math.max(1, [...text].length)));
    send({ type: "text", text: text.repeat(repeats) });
  } else {
    send({ type: "text", text });
  }
  endTurn();
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  for (;;) {
    const index = buffer.indexOf("\n");
    if (index < 0) break;
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line === "") continue;
    try {
      handleCommand(JSON.parse(line) as IncomingCommand);
    } catch {
      // 不是 JSON 的一行：按平台的日志看，脚本不吭声。
    }
  }
});
process.stdin.on("end", () => {
  // 平台把管道关了：收尾退出。
  process.exit(0);
});

if (IGNORE_TERM && process.platform !== "win32") {
  process.on("SIGTERM", () => {
    // 故意不理会：平台到点会强杀（A-17 的「不理会退出请求」）。
  });
}

if (NEVER_READY) {
  // 永远不报就绪：平台 60 秒后按 start_timeout 收场（A-14）。
  setInterval(() => undefined, 60_000).unref();
} else if (READY_DELAY > 0) {
  setTimeout(becomeReady, READY_DELAY).unref();
} else {
  becomeReady();
}
