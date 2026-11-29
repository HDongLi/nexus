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
 *   FAKE_RESUME_ECHO   设了就把收到的续接标识原样交回一段（A-20 的验收）
 *   FAKE_IGNORE_TERM   设了就不理会退出请求（POSIX；Windows 的终止无从商量）
 *
 * echo 只回命令的 text 字段（2026-11-29 修订，审查 D-01）：平台把附件放在命令的结构化字段里，正文只带
 * 人的话；echo 把收到的附件**名字**（不报路径）回成一段「收到 N 个附件：…」，给 A-42 的集成观测当
 * 不泄密的证据——回显路径会把服务器路径带进轨迹（A-06/A-74 被穿）。
 *
 * 不 import 任何东西：脚本要能被 `node <本文件>` 直接跑（Node 24 直接运行 .ts）。
 */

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

let ready = false;
let turnOpen = false;
let messagesSeen = 0;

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
