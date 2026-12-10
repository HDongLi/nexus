// 驻 Dev 开发中枢机的人话多机监控桥入口（2026-12-10 T-0119，设计 3B §1.1–§1.3）：
//   node tools/kuma-bridge.ts --config <path> [--once]
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createInitialNodeRuntimeState,
  evaluateKumaNodePoll,
  resolveIngestBearerToken,
  validateKumaBridgeConfig,
  type KumaBridgeConfig,
  type KumaBridgeIngestEvent,
  type KumaNodeRuntimeState,
} from "./kuma-bridge-core.ts";
import { fetchKumaNodeObservation, postLiteratureIngestEvent } from "./kuma-bridge-http.ts";

export { fetchKumaNodeObservation, postLiteratureIngestEvent } from "./kuma-bridge-http.ts";

const USAGE = [
  "用法：",
  "  node tools/kuma-bridge.ts --config <配置文件路径>          常驻定时拉取各生产节点 Kuma 并推送告警",
  "  node tools/kuma-bridge.ts --config <配置文件路径> --once   执行单轮探测与推送后立即退出",
].join("\n");

export interface KumaBridgeLogger {
  info(message: string): void;
  warn(message: string): void;
}

export interface KumaBridgePollSummary {
  emitted: KumaBridgeIngestEvent[];
  deliveredCount: number;
  failedCount: number;
}

export interface KumaBridgeRunner {
  pollOnce(nowMs?: number): Promise<KumaBridgePollSummary>;
  getNodeState(nodeId: string): KumaNodeRuntimeState | undefined;
}

/** 创建有状态的多节点 Kuma 监控桥执行器（测试可注入时钟，生产按配置周期驱动）。 */
export function createKumaBridgeRunner(params: {
  config: KumaBridgeConfig;
  bearerToken: string;
  now?: (() => number) | undefined;
  log?: KumaBridgeLogger | undefined;
}): KumaBridgeRunner {
  const { config, bearerToken } = params;
  const nowFn = params.now ?? (() => Date.now());
  const states = new Map<string, KumaNodeRuntimeState>(
    config.nodes.map((node) => [node.nodeId, createInitialNodeRuntimeState(node.nodeId)]),
  );
  // 若本机 R223 短暂重启未送达，按 externalId 暂存下一拍幂等补推，绝不丢告警亦不泄漏令牌
  const retryOutbox = new Map<string, KumaBridgeIngestEvent>();

  return {
    getNodeState(nodeId: string): KumaNodeRuntimeState | undefined {
      return states.get(nodeId);
    },
    async pollOnce(explicitNowMs?: number): Promise<KumaBridgePollSummary> {
      const tickMs = explicitNowMs ?? nowFn();
      const observations = await Promise.all(
        config.nodes.map(async (node) => ({
          node,
          observation: await fetchKumaNodeObservation(node, config.requestTimeoutMs),
        })),
      );

      const emitted: KumaBridgeIngestEvent[] = [];
      for (const { node, observation } of observations) {
        const prevState = states.get(node.nodeId) ?? createInitialNodeRuntimeState(node.nodeId);
        const { nextState, events } = evaluateKumaNodePoll({
          prevState,
          node,
          config,
          observation,
          nowMs: tickMs,
        });
        states.set(node.nodeId, nextState);
        for (const ev of events) {
          emitted.push(ev);
          retryOutbox.set(ev.externalId, ev);
        }
      }

      let deliveredCount = 0;
      let failedCount = 0;
      for (const [externalId, ev] of retryOutbox) {
        const pushed = await postLiteratureIngestEvent({
          ingestUrl: config.ingestUrl,
          bearerToken,
          event: ev,
          timeoutMs: config.requestTimeoutMs,
        });
        if (pushed.ok) {
          retryOutbox.delete(externalId);
          deliveredCount += 1;
          params.log?.info(`[kuma-bridge] 已推送 ${ev.kind} (${ev.correlationKey})`);
        } else {
          failedCount += 1;
          params.log?.warn(
            `[kuma-bridge] 推送 ${ev.kind} 失败 (${pushed.errorKind}${pushed.status === undefined ? "" : ` HTTP ${String(pushed.status)}`})，留待下轮幂等重试`,
          );
        }
      }

      return { emitted, deliveredCount, failedCount };
    },
  };
}

export function parseKumaBridgeCliArgs(
  argv: readonly string[],
): { ok: true; configPath: string; once: boolean } | { ok: false; reason: string } {
  let configPath = "";
  let once = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--config") {
      configPath = (argv[++i] ?? "").trim();
    } else if (arg === "--once") {
      once = true;
    } else {
      return { ok: false, reason: `不认识的参数：${String(arg)}` };
    }
  }
  if (configPath === "") return { ok: false, reason: "缺少必填参数 --config <配置文件路径>" };
  return { ok: true, configPath, once };
}

export async function runKumaBridgeCli(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  log: KumaBridgeLogger = { info: (m) => console.log(m), warn: (m) => console.error(m) },
): Promise<number> {
  const parsedArgs = parseKumaBridgeCliArgs(argv);
  if (!parsedArgs.ok) {
    log.warn(`${parsedArgs.reason}\n${USAGE}`);
    return 2;
  }

  let rawConfig: unknown;
  try {
    rawConfig = JSON.parse(await readFile(parsedArgs.configPath, "utf8")) as unknown;
  } catch (err) {
    log.warn(
      `无法读取或解析配置文件 ${parsedArgs.configPath}：${err instanceof Error ? err.message : String(err)}`,
    );
    return 1;
  }

  const validated = validateKumaBridgeConfig(rawConfig);
  if (!validated.ok) {
    log.warn(`kuma-bridge 配置不合法：\n${validated.problems.map((p) => `  · ${p}`).join("\n")}`);
    return 1;
  }

  const tokenRes = resolveIngestBearerToken(validated.config.ingestTokenEnv, env);
  if (!tokenRes.ok) {
    log.warn(`kuma-bridge 令牌校验未通过：${tokenRes.reason}`);
    return 1;
  }

  const runner = createKumaBridgeRunner({
    config: validated.config,
    bearerToken: tokenRes.token,
    log,
  });

  if (parsedArgs.once) {
    const summary = await runner.pollOnce();
    return summary.failedCount > 0 ? 1 : 0;
  }

  log.info(
    `[kuma-bridge] 常驻监控桥启动：监控 ${String(validated.config.nodes.length)} 个节点，间隔 ${String(validated.config.pollIntervalMs)} ms`,
  );

  let stopped = false;
  let sleepTimer: ReturnType<typeof setTimeout> | undefined;
  let wakeStop: (() => void) | undefined;

  const requestStop = (signal: string): void => {
    if (stopped) return;
    stopped = true;
    log.info(`[kuma-bridge] 收到 ${signal}，正在优雅退出`);
    if (sleepTimer !== undefined) clearTimeout(sleepTimer);
    wakeStop?.();
  };

  const onSigint = (): void => requestStop("SIGINT");
  const onSigterm = (): void => requestStop("SIGTERM");
  const onSighup = (): void => requestStop("SIGHUP");
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  process.on("SIGHUP", onSighup);

  try {
    while (!stopped) {
      await runner.pollOnce();
      if (stopped) break;
      await new Promise<void>((resolveSleep) => {
        wakeStop = resolveSleep;
        sleepTimer = setTimeout(resolveSleep, validated.config.pollIntervalMs);
      });
    }
  } finally {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    process.off("SIGHUP", onSighup);
  }
  return 0;
}

const isMainEntry =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMainEntry) {
  runKumaBridgeCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      console.error(`[kuma-bridge] 异常退出：${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    },
  );
}
