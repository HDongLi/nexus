import { createHash } from "node:crypto";
import * as http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import type { Duplex } from "node:stream";
import {
  encodeServerTextFrame,
  postJsonLoopback,
  simulateFakeOpenhandsTurn,
  type FakeOpenhandsConversation,
  type FakeOpenhandsTurnBehavior,
} from "./fake-openhands-turn.ts";

/**
 * 内存假 OpenHands Agent Server（2026-12-10 T-0113 设计 1A §6.3，严守 A-27 真假同契约）：
 * - 仅依赖 Node 原生模块，全程异步调用（架构闸 blocking 巡查 modules/** 非测试文件，零 *Sync）；
 * - 集成测试进程内调用 startFakeOpenhandsServer()；端到端可作为独立进程启动：
 *   `node modules/sessions/testing/fake-openhands-server.ts`（读 FAKE_OPENHANDS_PORT，输出 `listening <port>`）。
 */

export type { FakeOpenhandsConversation, FakeOpenhandsTurnBehavior };

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export type FakeOpenhandsWsBehavior = "normal" | "hang_handshake" | "reject_upgrade";

export interface FakeOpenhandsOptions {
  port?: number | undefined;
  apiKey?: string | undefined;
  healthStatus?: number | undefined;
  healthHang?: boolean | undefined;
  createStatus?: number | undefined;
  wsBehavior?: FakeOpenhandsWsBehavior | undefined;
  turnBehavior?: FakeOpenhandsTurnBehavior | undefined;
  errorMessage?: string | undefined;
}

export interface FakeOpenhandsRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
}

export interface FakeOpenhandsServer {
  readonly url: string;
  readonly requests: FakeOpenhandsRequest[];
  conversations(): ReadonlyMap<string, FakeOpenhandsConversation>;
  /** 模拟常驻服务重启丢失会话内存，使下次 /resume 返回 404 触发换号重起（A-20）。 */
  dropConversation(id: string): void;
  configure(patch: Partial<FakeOpenhandsOptions>): void;
  postReceipt(apiBase: string, credential: string, payload: unknown): Promise<number>;
  close(): Promise<void>;
}

export async function startFakeOpenhandsServer(
  initial: FakeOpenhandsOptions = {},
): Promise<FakeOpenhandsServer> {
  const state = {
    apiKey: initial.apiKey,
    healthStatus: initial.healthStatus ?? 200,
    healthHang: initial.healthHang ?? false,
    createStatus: initial.createStatus ?? 201,
    wsBehavior: (initial.wsBehavior ?? "normal") as FakeOpenhandsWsBehavior,
    turnBehavior: (initial.turnBehavior ?? "normal") as FakeOpenhandsTurnBehavior,
    errorMessage: initial.errorMessage ?? "Upstream LLM 401 unauthorized",
  };
  const requests: FakeOpenhandsRequest[] = [];
  const conversations = new Map<string, FakeOpenhandsConversation>();
  const socketsByConv = new Map<string, Set<Duplex>>();
  const allConnections = new Set<Socket>();
  const turnTokens = new Map<string, number>();

  const broadcast = (convId: string, event: Record<string, unknown>): void => {
    const frame = encodeServerTextFrame(JSON.stringify(event));
    for (const sock of socketsByConv.get(convId) ?? []) {
      if (!sock.destroyed && sock.writable) sock.write(frame);
    }
  };

  const replyJson = (res: http.ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  const checkKey = (headers: http.IncomingHttpHeaders): boolean =>
    state.apiKey === undefined ||
    state.apiKey === "" ||
    headers["x-session-api-key"] === state.apiKey;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      const urlPath = (req.url ?? "/").split("?")[0] ?? "/";
      requests.push({
        method: req.method ?? "",
        path: urlPath,
        headers: req.headers,
        body: bodyStr,
      });
      if (!checkKey(req.headers)) {
        replyJson(res, 401, { error: "invalid api key" });
        return;
      }
      if (req.method === "GET" && urlPath === "/health") {
        if (state.healthHang) return;
        replyJson(res, state.healthStatus, { status: state.healthStatus === 200 ? "ok" : "down" });
        return;
      }
      if (req.method === "POST" && urlPath === "/api/conversations") {
        if (state.createStatus < 200 || state.createStatus >= 300) {
          replyJson(res, state.createStatus, { error: "create rejected" });
          return;
        }
        const parsed = (bodyStr === "" ? {} : JSON.parse(bodyStr)) as Record<string, unknown>;
        const id = String(parsed.conversation_id ?? `conv-${String(conversations.size + 1)}`);
        const wsObj = (parsed.workspace ?? {}) as Record<string, unknown>;
        const agentObj = (parsed.agent ?? {}) as Record<string, unknown>;
        conversations.set(id, {
          id,
          workingDir: String(wsObj.working_dir ?? ""),
          toolsMode: String(agentObj.tools_mode ?? "readonly"),
          systemPromptAppend: String(agentObj.system_prompt_append ?? ""),
          llm: (parsed.llm ?? {}) as Record<string, unknown>,
          skills: Array.isArray(parsed.skills) ? parsed.skills : [],
          mcpConfig: Array.isArray(parsed.mcp_config) ? parsed.mcp_config : [],
          sessionEnv: (parsed.session_env ?? {}) as Record<string, string>,
          status: "idle",
          messages: [],
          pauseCount: 0,
          stopCount: 0,
          resumeCount: 0,
        });
        replyJson(res, state.createStatus, { conversation_id: id, status: "idle" });
        return;
      }
      const match = /^\/api\/conversations\/([^/]+)(?:\/(resume|events|pause|stop))?$/.exec(
        urlPath,
      );
      if (match !== null) {
        const convId = decodeURIComponent(match[1] ?? "");
        const sub = match[2];
        const conv = conversations.get(convId);
        if (conv === undefined) {
          replyJson(res, 404, { error: "conversation not found" });
          return;
        }
        if (req.method === "DELETE" && sub === undefined) {
          for (const sock of socketsByConv.get(convId) ?? []) sock.destroy();
          socketsByConv.delete(convId);
          conversations.delete(convId);
          replyJson(res, 200, { ok: true });
          return;
        }
        if (
          (req.method === "POST" && sub === "resume") ||
          (req.method === "GET" && sub === undefined)
        ) {
          conv.resumeCount += 1;
          if (bodyStr !== "") {
            const parsed = JSON.parse(bodyStr) as Record<string, unknown>;
            const wsObj = (parsed.workspace ?? {}) as Record<string, unknown>;
            if (typeof wsObj.working_dir === "string") conv.workingDir = wsObj.working_dir;
            if (Array.isArray(parsed.skills)) conv.skills = parsed.skills;
            if (Array.isArray(parsed.mcp_config)) conv.mcpConfig = parsed.mcp_config;
            if (typeof parsed.session_env === "object" && parsed.session_env !== null) {
              conv.sessionEnv = parsed.session_env as Record<string, string>;
            }
          }
          conv.status = "idle";
          replyJson(res, 200, { conversation_id: convId, status: conv.status });
          return;
        }
        if (req.method === "POST" && sub === "events") {
          const parsed = (bodyStr === "" ? {} : JSON.parse(bodyStr)) as {
            content?: Array<{ text?: string }>;
          };
          const userText = String(parsed.content?.[0]?.text ?? "");
          conv.messages.push(userText);
          replyJson(res, 200, { ok: true });
          const token = (turnTokens.get(convId) ?? 0) + 1;
          turnTokens.set(convId, token);
          void simulateFakeOpenhandsTurn({
            conv,
            userText,
            token,
            isCurrentToken: () => turnTokens.get(convId) === token,
            turnBehavior: state.turnBehavior,
            errorMessage: state.errorMessage,
            broadcast,
          });
          return;
        }
        if (req.method === "POST" && sub === "pause") {
          conv.pauseCount += 1;
          turnTokens.set(convId, (turnTokens.get(convId) ?? 0) + 1);
          conv.status = "paused";
          broadcast(convId, { kind: "PauseEvent", source: "user" });
          broadcast(convId, { kind: "ConversationStateUpdateEvent", execution_status: "paused" });
          replyJson(res, 200, { ok: true });
          return;
        }
        if (req.method === "POST" && sub === "stop") {
          conv.stopCount += 1;
          turnTokens.set(convId, (turnTokens.get(convId) ?? 0) + 1);
          conv.status = "stopped";
          for (const sock of socketsByConv.get(convId) ?? []) sock.end();
          socketsByConv.delete(convId);
          replyJson(res, 200, { ok: true });
          return;
        }
      }
      replyJson(res, 404, { error: "not found" });
    });
  });

  server.on("connection", (sock) => {
    allConnections.add(sock);
    sock.on("close", () => allConnections.delete(sock));
  });

  server.on("upgrade", (req, socket, head) => {
    const urlPath = (req.url ?? "/").split("?")[0] ?? "/";
    requests.push({ method: "UPGRADE", path: urlPath, headers: req.headers, body: "" });
    if (!checkKey(req.headers) || state.wsBehavior === "reject_upgrade") {
      socket.write("HTTP/1.1 503 Service Unavailable\r\n\r\n");
      socket.destroy();
      return;
    }
    const match = /^\/sockets\/events\/([^/]+)$/.exec(urlPath);
    const key = req.headers["sec-websocket-key"];
    if (match === null || typeof key !== "string") {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }
    const convId = decodeURIComponent(match[1] ?? "");
    const conv = conversations.get(convId);
    if (conv === undefined) {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }
    if (state.wsBehavior === "hang_handshake") return;
    const accept = createHash("sha1").update(`${key}${WS_GUID}`).digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "\r\n",
      ].join("\r\n"),
    );
    if (head.byteLength > 0) socket.unshift(head);
    let set = socketsByConv.get(convId);
    if (set === undefined) {
      set = new Set();
      socketsByConv.set(convId, set);
    }
    set.add(socket);
    socket.on("close", () => set?.delete(socket));
    socket.on("error", () => set?.delete(socket));
    socket.resume();
    const initialStatus =
      conv.status === "running" ? "running" : conv.status === "paused" ? "paused" : "idle";
    socket.write(
      encodeServerTextFrame(
        JSON.stringify({ kind: "ConversationStateUpdateEvent", execution_status: initialStatus }),
      ),
    );
  });

  await new Promise<void>((resolve) =>
    server.listen(initial.port ?? 0, "127.0.0.1", () => resolve()),
  );
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(port)}`,
    requests,
    conversations: () => conversations,
    dropConversation(id) {
      for (const sock of socketsByConv.get(id) ?? []) sock.destroy();
      socketsByConv.delete(id);
      conversations.delete(id);
    },
    configure(patch) {
      if ("apiKey" in patch) state.apiKey = patch.apiKey;
      if (patch.healthStatus !== undefined) state.healthStatus = patch.healthStatus;
      if (patch.healthHang !== undefined) state.healthHang = patch.healthHang;
      if (patch.createStatus !== undefined) state.createStatus = patch.createStatus;
      if (patch.wsBehavior !== undefined) state.wsBehavior = patch.wsBehavior;
      if (patch.turnBehavior !== undefined) state.turnBehavior = patch.turnBehavior;
      if (patch.errorMessage !== undefined) state.errorMessage = patch.errorMessage;
    },
    postReceipt: (apiBase, credential, payload) => postJsonLoopback(apiBase, credential, payload),
    async close() {
      for (const sock of allConnections) sock.destroy();
      allConnections.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** 独立进程启动入口（供前端 Playwright E2E webServer 托管）：读 FAKE_OPENHANDS_PORT，输出 `listening <port>`。 */
async function main(): Promise<void> {
  const fake = await startFakeOpenhandsServer({
    port: Number(process.env.FAKE_OPENHANDS_PORT ?? "0"),
  });
  process.stdout.write(`listening ${new URL(fake.url).port}\n`);
}

if (import.meta.main) void main();
