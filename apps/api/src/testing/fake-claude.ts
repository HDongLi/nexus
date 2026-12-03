/**
 * 假的 Claude Code（2026-12-02 T-0068，设计 04b「验证」）：照实测的线协议说话、不起模型，给集成测试用。
 * 平台拉起它时带的旗标和真的一样（-p、流式输入输出、--tools 或 --permission-mode、--session-id 或 --resume……），
 * 它照这些旗标演；线上的每一行照设计 04b 文末「实测记录」的原文写，不照实现写（假件要和真件同一个契约）。
 * 它交的每一行在 fake-claude-lines.ts（拆出去只因为铁律 8 的行数上限）。
 *
 * 行为：
 *   握手   收到 control_request initialize → 回 control_response success（request_id 原样带回）
 *   消息   每条消息回一行 system/init，再按消息里的暗号演，最后回一行 result：
 *            FAKE_THINK      先交一个 thinking 块
 *            FAKE_TOOL       两次工具调用：Read 的结果是字符串、Bash 的结果是块数组；夹着几百行 thinking_tokens
 *            FAKE_DENIED     Write 被拒：permission_denied、出错的 tool_result、result 带 permission_denials
 *            FAKE_API_ERROR  认证不通：合成的 assistant 行、is_error 的 result
 *            FAKE_LONG       长回合：init 之后不吭声，收到打断才回被打断的 result（进程留着）
 *            FAKE_PREVIOUS   答上一句是什么（验续接：小本子上有历史才答得上来）
 *            含「只回复一个字」 答「好」（试一下那一句）；别的一律回声
 *   打断   control_request interrupt → 回 control_response、合成的 user 文本行、被打断的 result；进程留着
 *   续接   --resume 的编号在小本子上没有 → 回「No conversation found with session ID」的 result、退出码 1
 *   编号   --session-id 的编号在小本子上已有 → 标准错误一行「is already in use」、退出码 1、标准输出空
 *
 * 环境变量：FAKE_CLAUDE_DIR 是它的小本子目录（launches.jsonl 记每次拉起的命令行，events.jsonl 记握手、打断这类事，
 * sessions/<编号>.json 记对话）；FAKE_CLAUDE_FAIL_START=1 起来就往标准错误写一行、退出码 1（验「退出之前的话」；取值 error 时那一行是 `Error: …` 的样子，规格 IN-21）；
 * FAKE_CLAUDE_API_ERROR=1 每条消息都报认证不通（试一下发的那句话里没法带暗号）。
 *
 * 只 import Node 的内建模块，调用一律异步：脚本要能被 `node <本文件>` 直接跑（Node 24 直接运行 .ts），
 * 闸 blocking 扫 apps/api/src 下的非测试文件，本文件也在请求路径的巡查范围内。
 */

import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createSpeaker, parseFlags } from "./fake-claude-lines.ts";

interface IncomingControl {
  type?: string;
  request_id?: string;
  request?: { subtype?: string };
}

interface IncomingUser {
  type?: string;
  message?: { role?: string; content?: unknown };
}

const DIR = process.env.FAKE_CLAUDE_DIR ?? "";
const HANDSHAKE_DELAY_MS = Number(process.env.FAKE_CLAUDE_HANDSHAKE_DELAY_MS ?? "20");
const flags = parseFlags(process.argv.slice(2));
const sessionId = flags.resume ?? flags.sessionId ?? "00000000-0000-4000-8000-000000000000";
const speaker = createSpeaker(flags, sessionId);

async function note(event: string, extra: Record<string, unknown> = {}): Promise<void> {
  if (DIR === "") return;
  await appendFile(
    join(DIR, "events.jsonl"),
    `${JSON.stringify({ event, pid: process.pid, ...extra })}\n`,
  ).catch(() => undefined);
}

const notebookPath = (id: string): string => join(DIR, "sessions", `${id}.json`);

async function readHistory(id: string): Promise<string[] | undefined> {
  try {
    const parsed = JSON.parse(await readFile(notebookPath(id), "utf8")) as { messages?: string[] };
    return Array.isArray(parsed.messages) ? parsed.messages : [];
  } catch {
    return undefined;
  }
}

async function writeHistory(id: string, messages: string[]): Promise<void> {
  await mkdir(join(DIR, "sessions"), { recursive: true });
  await writeFile(notebookPath(id), JSON.stringify({ messages }), "utf8");
}

let turnOpen = false;
let history: string[] = [];
let interruptRequestId = "";

async function onMessage(content: unknown): Promise<void> {
  const text = typeof content === "string" ? content : "";
  speaker.init();
  turnOpen = true;
  if (text.includes("FAKE_LONG")) {
    await note("long_turn_open");
    return;
  }
  if (process.env.FAKE_CLAUDE_API_ERROR === "1" || text.includes("FAKE_API_ERROR")) {
    speaker.assistant(
      { type: "text", text: "Not logged in · Please run /login" },
      { model: "<synthetic>", error: "authentication_failed", is_api_error_message: true },
    );
    speaker.result({
      isError: true,
      terminalReason: "api_error",
      result: "Not logged in · Please run /login",
    });
  } else {
    const reply = speaker.act(text, history);
    speaker.assistant({ type: "text", text: reply });
    speaker.result({
      result: reply,
      ...(text.includes("FAKE_DENIED")
        ? {
            denials: [
              {
                tool_name: "Write",
                tool_use_id: "call_write-1",
                tool_input: { file_path: "out.txt" },
              },
            ],
          }
        : {}),
    });
  }
  turnOpen = false;
  history.push(text);
  await writeHistory(sessionId, history);
}

function onInterrupt(): void {
  speaker.controlResponse(interruptRequestId, { still_queued: [] });
  if (!turnOpen) return;
  turnOpen = false;
  speaker.interrupted();
}

let buffer = "";

async function handleLine(line: string): Promise<void> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return;
  }
  if (typeof parsed !== "object" || parsed === null) return;
  const row = parsed as IncomingControl & IncomingUser;
  if (row.type === "control_request") {
    const subtype = row.request?.subtype;
    if (subtype === "initialize") {
      await note("initialize");
      setTimeout(() => {
        speaker.controlResponse(row.request_id, {
          commands: ["fake"],
          models: {},
          account: {},
          pid: process.pid,
          claude_code_version: "fake-2.1.318",
          current_permission_mode: flags.permissionMode,
        });
      }, HANDSHAKE_DELAY_MS).unref();
    } else if (subtype === "interrupt") {
      interruptRequestId = row.request_id ?? "";
      await note("interrupt");
      onInterrupt();
    }
    return;
  }
  if (row.type === "user") await onMessage(row.message?.content);
}

async function main(): Promise<void> {
  if (DIR !== "") {
    await mkdir(join(DIR, "sessions"), { recursive: true });
    await appendFile(
      join(DIR, "launches.jsonl"),
      `${JSON.stringify({ pid: process.pid, argv: process.argv.slice(2), cwd: process.cwd() })}\n`,
    );
  }
  if (process.env.FAKE_CLAUDE_FAIL_START === "1") {
    // 不写成「名字: 一串 ASCII」：那一行要过平台的检查件（出方向），named-secret 那条宽式子会把「Error: …」整句脱敏掉。
    process.stderr.write("fake-claude cannot start because FAKE_CLAUDE_FAIL_START is set\n");
    process.exit(1);
  }
  if (process.env.FAKE_CLAUDE_FAIL_START === "error") {
    // 2026-12-03 T-0095（规格 IN-21）：照真助手最常见的样子往标准错误写一行 `Error: …` 再退出，
    // 验「退出之前的话」在 named-secret 收紧之后读得出原句。上面那个取值和断言它的用例一个字不动。
    process.stderr.write("Error: fake-claude: cannot start (exit 1)\n");
    process.exit(1);
  }
  if (flags.resume !== undefined) {
    const saved = await readHistory(flags.resume);
    if (saved === undefined) {
      const message = `No conversation found with session ID: ${flags.resume}`;
      process.stderr.write(`${message}\n`);
      speaker.result({ isError: true, errors: [message] });
      process.exit(1);
    }
    history = saved;
  } else if (flags.sessionId !== undefined) {
    if ((await readHistory(flags.sessionId)) !== undefined) {
      process.stderr.write(`Error: Session ID ${flags.sessionId} is already in use.\n`);
      process.exit(1);
    }
    await writeHistory(flags.sessionId, []);
  }
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk;
    for (;;) {
      const index = buffer.indexOf("\n");
      if (index < 0) break;
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line === "") continue;
      void handleLine(line);
    }
  });
  process.stdin.on("end", () => {
    // 平台把管道关了：收尾退出。
    void note("stdin_end").then(() => process.exit(0));
  });
}

void main();
