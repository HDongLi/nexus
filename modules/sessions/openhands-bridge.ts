import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import type * as http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { AdapterConnectInput } from "./adapter.ts";
import {
  discoverWorkspaceSkills,
  mergeOpenhandsMcpConfig,
  mergeOpenhandsSkills,
  resolveOpenhandsLlmConfig,
  resolveOpenhandsMcpConfig,
  type OpenhandsProjectCapabilities,
} from "./openhands-skills.ts";
import {
  checkOpenhandsHealth,
  connectLoopbackWebSocket,
  createSessionAgent,
  DEFAULT_OPENHANDS_REQUEST_TIMEOUT_MS,
  destroyAllOpenhandsAgents,
  loopbackHttpRequest,
  OpenhandsStartError,
  parseLoopbackServerUrl,
  releaseAgent,
  type LoopbackTarget,
  type LoopbackWsHandle,
} from "./openhands-transport.ts";
import type { LaunchedProcess } from "./shared.ts";

/**
 * 常驻 OpenHands Agent Server 会话生命周期桥（2026-12-10 T-0113 设计 1A §2.2）：
 * 承接首次创建（POST /api/conversations）、按 conversation_id 唤醒续接（/resume，404/410 触发单次换号重起 A-20）、
 * WS 实时事件流、发消息（POST .../events）、打断（POST .../pause）与停止（/pause + /stop；probe 走 DELETE）。
 */

export {
  checkOpenhandsHealth,
  destroyAllOpenhandsAgents,
  OpenhandsStartError,
  parseLoopbackServerUrl,
};

function singleLineJson(frame: string): string {
  if (!frame.includes("\n") && !frame.includes("\r")) return frame;
  try {
    return JSON.stringify(JSON.parse(frame));
  } catch {
    return frame.replace(/[\r\n]+/g, " ");
  }
}

/** 建立进程内虚拟 LaunchedProcess（零 OS 子进程开销，无缝对接 launch.ts / supervisor.ts / probe）。 */
export function connectOpenhandsBridge(
  input: AdapterConnectInput & { systemPromptAppend: string },
): LaunchedProcess {
  const stdout = new PassThrough();
  const callbacks: Array<(code: number | null, error?: Error) => void> = [];
  let exited: { code: number | null; error?: Error } | undefined;
  let ws: LoopbackWsHandle | undefined;
  let agent: http.Agent | undefined;
  let probeDir: string | undefined;
  let closing: Promise<void> | undefined;
  let pauseInFlight: Promise<void> | undefined;
  let pauseSent = false;
  let remoteWorking = false;
  let msgChain: Promise<void> = Promise.resolve();
  const conversationId = input.resume ?? input.contextId ?? randomUUID();
  const timeoutMs = input.openhands?.requestTimeoutMs ?? DEFAULT_OPENHANDS_REQUEST_TIMEOUT_MS;
  const apiKey = input.openhands?.apiKey;
  const target = parseLoopbackServerUrl(input.openhands?.serverUrl);

  const emitExit = (code: number | null, error?: Error): void => {
    if (exited !== undefined) return;
    exited = { code, ...(error === undefined ? {} : { error }) };
    if (agent !== undefined) releaseAgent(agent);
    stdout.end();
    for (const cb of callbacks.splice(0)) cb(code, error);
  };

  const cleanupProbeDir = async (): Promise<void> => {
    if (probeDir !== undefined) {
      const dir = probeDir;
      probeDir = undefined;
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  };

  const sendPause = (activeTarget: LoopbackTarget, activeAgent: http.Agent): Promise<void> => {
    pauseSent = true;
    const p = loopbackHttpRequest({
      target: activeTarget,
      method: "POST",
      path: `/api/conversations/${encodeURIComponent(conversationId)}/pause`,
      body: {},
      apiKey,
      timeoutMs,
      agent: activeAgent,
    })
      .then(() => undefined)
      .catch(() => undefined);
    pauseInFlight = p;
    return p;
  };

  const shutdownBridge = (): Promise<void> => {
    if (closing !== undefined) return closing;
    closing = (async () => {
      ws?.close();
      ws = undefined;
      if (target !== undefined && agent !== undefined && exited === undefined) {
        if (input.kind === "probe") {
          await loopbackHttpRequest({
            target,
            method: "DELETE",
            path: `/api/conversations/${encodeURIComponent(conversationId)}`,
            apiKey,
            timeoutMs,
            agent,
          }).catch(() => undefined);
        } else {
          if (pauseInFlight !== undefined) await pauseInFlight;
          else if (remoteWorking && !pauseSent) await sendPause(target, agent);
          await loopbackHttpRequest({
            target,
            method: "POST",
            path: `/api/conversations/${encodeURIComponent(conversationId)}/stop`,
            body: {},
            apiKey,
            timeoutMs,
            agent,
          }).catch(() => undefined);
        }
      }
      await cleanupProbeDir();
      emitExit(0);
    })();
    return closing;
  };

  void (async () => {
    if (target === undefined) {
      emitExit(null, new OpenhandsStartError("unconfigured", "未配置 OpenHands 常驻服务地址"));
      return;
    }
    agent = createSessionAgent(target.protocol);
    try {
      let workingDir = input.cwd ?? "";
      if (input.kind === "probe") {
        probeDir = await mkdtemp(join(tmpdir(), "nexus-oh-probe-"));
        workingDir = probeDir;
      }
      const sessionEnv = {
        NEXUS_API_BASE: input.sessionEnv.apiBase,
        NEXUS_SESSION_ID: input.sessionEnv.sessionId,
        NEXUS_SESSION_CREDENTIAL: input.sessionEnv.credential,
      };
      const emptyCaps: OpenhandsProjectCapabilities = { skills: [], mcpServers: [] };
      const [workspaceSkills, gatewayCaps] =
        input.kind === "probe"
          ? [[], emptyCaps]
          : await Promise.all([
              discoverWorkspaceSkills(workingDir, input.assistant.skills),
              input.projectId !== undefined && input.resolveProjectCapabilities !== undefined
                ? input.resolveProjectCapabilities(input.projectId).catch((err: unknown) => {
                    input.warn?.(
                      { err, projectId: input.projectId },
                      "解析工程网关能力失败，退回本地能力",
                    );
                    return emptyCaps;
                  })
                : Promise.resolve(emptyCaps),
            ]);
      const skills = mergeOpenhandsSkills(workspaceSkills, gatewayCaps.skills);
      const mcpConfig =
        input.kind === "probe"
          ? []
          : mergeOpenhandsMcpConfig(
              resolveOpenhandsMcpConfig({
                mcpServers: input.assistant.mcpServers,
                kind: input.kind,
                platformEnv: input.platformEnv,
                warn: input.warn,
              }),
              gatewayCaps.mcpServers,
            );
      if (input.resume !== undefined) {
        let res = await loopbackHttpRequest({
          target,
          method: "POST",
          path: `/api/conversations/${encodeURIComponent(input.resume)}/resume`,
          body: {
            workspace: { workspace_type: "local", working_dir: workingDir },
            skills,
            mcp_config: mcpConfig,
            session_env: sessionEnv,
          },
          apiKey,
          timeoutMs,
          agent,
        });
        if (res.status === 405) {
          res = await loopbackHttpRequest({
            target,
            method: "GET",
            path: `/api/conversations/${encodeURIComponent(input.resume)}`,
            apiKey,
            timeoutMs,
            agent,
          });
        }
        if (res.status === 404 || res.status === 410) {
          releaseAgent(agent);
          stdout.write(`${JSON.stringify({ kind: "NexusResumeFailed" })}\n`);
          return;
        }
        if (res.status < 200 || res.status >= 300) {
          throw new OpenhandsStartError("unreachable", `resume status ${String(res.status)}`);
        }
      } else {
        const toolsMode =
          input.kind === "sandbox" ? "full" : input.kind === "probe" ? "none" : "readonly";
        const res = await loopbackHttpRequest({
          target,
          method: "POST",
          path: "/api/conversations",
          body: {
            conversation_id: conversationId,
            workspace: { workspace_type: "local", working_dir: workingDir },
            llm: resolveOpenhandsLlmConfig({
              model: input.assistant.model,
              effort: input.assistant.effort,
              env: input.assistant.env,
              envNames: input.assistant.envNames,
              platformEnv: input.platformEnv,
              warn: input.warn,
            }),
            skills,
            mcp_config: mcpConfig,
            agent: {
              tools_mode: toolsMode,
              ...(input.systemPromptAppend === ""
                ? {}
                : { system_prompt_append: input.systemPromptAppend }),
            },
            session_env: sessionEnv,
          },
          apiKey,
          timeoutMs,
          agent,
        });
        if (res.status < 200 || res.status >= 300) {
          throw new OpenhandsStartError("unreachable", `create status ${String(res.status)}`);
        }
      }
      if (closing !== undefined || exited !== undefined) return;
      ws = connectLoopbackWebSocket({
        target,
        path: `/sockets/events/${encodeURIComponent(conversationId)}`,
        apiKey,
        onTextFrame(frame) {
          const line = singleLineJson(frame);
          if (line.includes('"running"')) remoteWorking = true;
          else if (
            line.includes('"paused"') ||
            line.includes('"idle"') ||
            line.includes('"finished"') ||
            line.includes('"PauseEvent"')
          ) {
            remoteWorking = false;
          }
          if (exited === undefined && closing === undefined) stdout.write(`${line}\n`);
        },
        onClose(err) {
          if (closing !== undefined || exited !== undefined) return;
          void cleanupProbeDir().finally(() =>
            emitExit(
              err === undefined ? 0 : null,
              err === undefined ? undefined : new OpenhandsStartError("unreachable", err.message),
            ),
          );
        },
      });
    } catch (err) {
      await cleanupProbeDir();
      const wrapped =
        err instanceof OpenhandsStartError
          ? err
          : new OpenhandsStartError("unreachable", (err as Error).message);
      emitExit(null, wrapped);
    }
  })();

  return {
    pid: undefined,
    stdout,
    stderr: null,
    writeLine(line: string) {
      if (
        exited !== undefined ||
        closing !== undefined ||
        target === undefined ||
        agent === undefined
      ) {
        throw new Error("OpenHands 会话桥已关闭");
      }
      let cmd: { type?: unknown; text?: unknown };
      try {
        cmd = JSON.parse(line) as { type?: unknown; text?: unknown };
      } catch {
        return;
      }
      const activeTarget = target;
      const activeAgent = agent;
      if (cmd.type === "interrupt") {
        void sendPause(activeTarget, activeAgent);
        return;
      }
      if (cmd.type === "message" && typeof cmd.text === "string") {
        const text = cmd.text;
        pauseSent = false;
        remoteWorking = true;
        msgChain = msgChain.then(async () => {
          if (exited !== undefined || closing !== undefined) return;
          try {
            const res = await loopbackHttpRequest({
              target: activeTarget,
              method: "POST",
              path: `/api/conversations/${encodeURIComponent(conversationId)}/events`,
              body: { role: "user", content: [{ type: "text", text }], run: true },
              apiKey,
              timeoutMs,
              agent: activeAgent,
            });
            if (res.status < 200 || res.status >= 300) {
              remoteWorking = false;
              stdout.write(
                `${JSON.stringify({ kind: "AgentErrorEvent", error: `请求被拒绝（HTTP ${String(res.status)}）` })}\n`,
              );
            }
          } catch (err) {
            remoteWorking = false;
            if (exited === undefined && closing === undefined) {
              stdout.write(
                `${JSON.stringify({ kind: "AgentErrorEvent", error: (err as Error).message })}\n`,
              );
            }
          }
        });
      }
    },
    onExit(callback) {
      if (exited !== undefined) {
        callback(exited.code, exited.error);
        return;
      }
      callbacks.push(callback);
    },
    requestExit() {
      void shutdownBridge();
    },
    async forceKill() {
      await shutdownBridge();
    },
  };
}
