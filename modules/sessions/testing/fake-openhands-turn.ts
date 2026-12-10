import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import * as http from "node:http";
import { join } from "node:path";

/**
 * 内存假 OpenHands 服务端的回合模拟与回执投递辅助（2026-12-10 T-0113 §6.3，拆出以守住单文件 ≤ 400 行）。
 * 全程仅用 Node 原生异步 API（零 *Sync）。
 */

export type FakeOpenhandsTurnBehavior = "normal" | "model_error" | "hang";

export interface FakeOpenhandsConversation {
  readonly id: string;
  workingDir: string;
  toolsMode: string;
  systemPromptAppend: string;
  llm: Record<string, unknown>;
  skills: unknown[];
  mcpConfig: unknown[];
  sessionEnv: Record<string, string>;
  status: "idle" | "running" | "paused" | "stopped";
  messages: string[];
  pauseCount: number;
  stopCount: number;
  resumeCount: number;
}

export function encodeServerTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const len = payload.byteLength;
  const head = len < 126 ? Buffer.alloc(2) : len < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
  head[0] = 0x81;
  if (len < 126) head[1] = len;
  else if (len < 65536) {
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([head, payload]);
}

function runGit(args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, windowsHide: true }, (err) => {
      if (err !== null) reject(err);
      else resolve();
    });
  });
}

export function postJsonLoopback(urlStr: string, token: string, payload: unknown): Promise<number> {
  if (urlStr === "") return Promise.resolve(0);
  let parsed: URL;
  try {
    parsed = new URL("/api/v1/receipts", urlStr);
  } catch {
    return Promise.resolve(0);
  }
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: parsed.hostname.replace(/^\[|\]$/g, ""),
        port: parsed.port === "" ? 80 : Number(parsed.port),
        method: "POST",
        path: parsed.pathname,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(body.byteLength),
          Authorization: `Bearer ${token}`,
        },
        agent: false,
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      },
    );
    req.on("error", () => resolve(0));
    req.write(body);
    req.end();
  });
}

async function executeSandboxTurn(
  conv: FakeOpenhandsConversation,
  userText: string,
): Promise<void> {
  const fileName = `openhands-${String(conv.messages.length)}.txt`;
  if (!userText.includes("FAKE_NO_COMMIT") && conv.workingDir !== "") {
    await writeFile(join(conv.workingDir, fileName), `${userText}\n`, "utf8");
    await runGit(["add", "-A"], conv.workingDir);
    await runGit(
      [
        "-c",
        "user.name=OpenHands",
        "-c",
        "user.email=openhands@local",
        "commit",
        "-m",
        `openhands turn ${String(conv.messages.length)}`,
      ],
      conv.workingDir,
    );
  }
  const apiBase = conv.sessionEnv.NEXUS_API_BASE ?? "";
  const cred = conv.sessionEnv.NEXUS_SESSION_CREDENTIAL ?? "";
  if (apiBase !== "" && cred !== "" && !userText.includes("FAKE_NO_RECEIPT")) {
    const payload = userText.includes("FAKE_BLOCKED")
      ? {
          status: "blocked",
          report: "需要确认实现方向",
          asks: [{ title: "选择方案", options: ["方案甲", "方案乙"], key: "choice" }],
        }
      : userText.includes("FAKE_FAILED")
        ? { status: "failed", report: "构建校验未通过" }
        : {
            status: "done",
            report: "沙盒改动已提交",
            emits: [{ type: "file", object: fileName, summary: "写入并提交任务文件" }],
            text: "已完成本轮沙盒变更。",
          };
    await postJsonLoopback(apiBase, cred, payload);
  }
}

export async function simulateFakeOpenhandsTurn(input: {
  conv: FakeOpenhandsConversation;
  userText: string;
  token: number;
  isCurrentToken: () => boolean;
  turnBehavior: FakeOpenhandsTurnBehavior;
  errorMessage: string;
  broadcast: (convId: string, event: Record<string, unknown>) => void;
}): Promise<void> {
  const { conv, userText, token, isCurrentToken, turnBehavior, errorMessage, broadcast } = input;
  conv.status = "running";
  broadcast(conv.id, {
    kind: "MessageEvent",
    source: "user",
    llm_message: { role: "user", content: [{ type: "text", text: userText }] },
  });
  broadcast(conv.id, { kind: "ConversationStateUpdateEvent", execution_status: "running" });
  broadcast(conv.id, { kind: "StreamingDeltaEvent", delta: "partial" });

  if (turnBehavior === "hang" || userText.includes("FAKE_LONG")) return;
  if (turnBehavior === "model_error" || userText.includes("FAKE_MODEL_ERROR")) {
    conv.status = "idle";
    broadcast(conv.id, { kind: "AgentErrorEvent", error: errorMessage });
    return;
  }
  if (conv.toolsMode === "none") {
    conv.status = "idle";
    broadcast(conv.id, {
      kind: "MessageEvent",
      source: "agent",
      llm_message: { role: "assistant", content: [{ type: "text", text: "好" }] },
    });
    broadcast(conv.id, { kind: "ConversationStateUpdateEvent", execution_status: "idle" });
    return;
  }

  broadcast(conv.id, {
    kind: "ActionEvent",
    source: "agent",
    thought: "检查工程目录",
    tool_name: "file_editor",
    tool_call_id: `call_${String(token)}_1`,
    action: { command: "view", path: join(conv.workingDir, "README.md") },
  });
  broadcast(conv.id, {
    kind: "ObservationEvent",
    tool_call_id: `call_${String(token)}_1`,
    content: "README ok",
  });

  const attachMatch = /附件（按路径读）：\n- [^\n]+：([^\n]+)/.exec(userText);
  if (attachMatch?.[1] !== undefined) {
    broadcast(conv.id, {
      kind: "ActionEvent",
      source: "agent",
      tool_name: "file_editor",
      tool_call_id: `call_${String(token)}_att`,
      action: { command: "view", path: attachMatch[1] },
    });
    broadcast(conv.id, {
      kind: "ObservationEvent",
      tool_call_id: `call_${String(token)}_att`,
      content: "attachment read",
    });
  }

  if (conv.toolsMode === "full") {
    await executeSandboxTurn(conv, userText).catch(() => undefined);
  }
  if (!isCurrentToken() || conv.status !== "running") return;
  conv.status = "idle";
  broadcast(conv.id, {
    kind: "MessageEvent",
    source: "agent",
    llm_message: {
      role: "assistant",
      content: [
        {
          type: "text",
          text: `收到（第 ${String(conv.messages.length)} 轮，技能 ${String(conv.skills.length)} 项）：${userText.split("\n")[0] ?? ""}`,
        },
      ],
    },
  });
  broadcast(conv.id, { kind: "ConversationStateUpdateEvent", execution_status: "idle" });
}
