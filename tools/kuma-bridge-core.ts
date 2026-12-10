import {
  formatHumanDuration,
  normalizeServiceKey,
  type KumaBridgeConfig,
  type KumaBridgeEventKind,
  type KumaBridgeNodeConfig,
  type KumaNodeObservation,
} from "./kuma-bridge-config.ts";

/**
 * 驻 Dev 机的人话多机监控桥纯状态机（2026-12-10 T-0119，设计 3B §1.2）。
 * 承载三条核心铁律：
 * ① 单服务连续 2 次失败防抖（单次闪断零告警）；
 * ② 同机 Kuma 连续 2 次不可达或同机 >= 3 个服务同掉合并为 1 条 kuma.host.down 防刷屏；
 * ③ 恢复后携带精确 durationSeconds 与原 correlationKey 发送 *.recovered 自动结案。
 */

export {
  formatHumanDuration,
  mapKumaStatusCode,
  normalizeServiceKey,
  parseKumaStatusSnapshot,
  resolveIngestBearerToken,
  sanitizeBridgeText,
  validateKumaBridgeConfig,
  type KumaBridgeConfig,
  type KumaBridgeEventKind,
  type KumaBridgeNodeConfig,
  type KumaFetchErrorKind,
  type KumaMonitorState,
  type KumaNodeObservation,
  type KumaParsedMonitor,
  type KumaServiceMapping,
} from "./kuma-bridge-config.ts";

export interface KumaServiceRuntimeState {
  serviceKey: string;
  serviceLabel: string;
  projectSlug?: string | undefined;
  consecutiveFailures: number;
  firstFailedAtMs: number | null;
  confirmedDown: boolean;
  downSinceMs: number | null;
  notifiedServiceDown: boolean;
}

export interface KumaNodeRuntimeState {
  nodeId: string;
  kumaConsecutiveFailures: number;
  kumaFirstFailedAtMs: number | null;
  hostDown: boolean;
  hostDownSinceMs: number | null;
  notifiedHostDown: boolean;
  services: Readonly<Record<string, KumaServiceRuntimeState>>;
}

export interface KumaBridgeIngestEvent {
  source: string;
  externalId: string;
  kind: KumaBridgeEventKind;
  severity: "critical" | "info";
  correlationKey: string;
  hostNode: string;
  projectSlug?: string | undefined;
  title: string;
  summary: string;
  occurredAt: string;
  attributes: Record<string, unknown>;
}

export function createInitialNodeRuntimeState(nodeId: string): KumaNodeRuntimeState {
  return {
    nodeId,
    kumaConsecutiveFailures: 0,
    kumaFirstFailedAtMs: null,
    hostDown: false,
    hostDownSinceMs: null,
    notifiedHostDown: false,
    services: {},
  };
}

/** 单节点一拍观测的纯状态转移与人话事件推导（设计 3B §1.2）。 */
export function evaluateKumaNodePoll(params: {
  prevState: KumaNodeRuntimeState;
  node: KumaBridgeNodeConfig;
  config: Pick<KumaBridgeConfig, "source" | "failureThreshold" | "hostMergeThreshold">;
  observation: KumaNodeObservation;
  nowMs: number;
}): { nextState: KumaNodeRuntimeState; events: KumaBridgeIngestEvent[] } {
  const { prevState, node, config, observation, nowMs } = params;
  const nowIso = new Date(nowMs).toISOString();
  const events: KumaBridgeIngestEvent[] = [];

  // 条件 A：Kuma 状态页自身拉取失败
  if (!observation.reachable) {
    const kumaConsecutiveFailures = prevState.kumaConsecutiveFailures + 1;
    const kumaFirstFailedAtMs = prevState.kumaFirstFailedAtMs ?? nowMs;
    let { hostDown, hostDownSinceMs, notifiedHostDown } = prevState;

    if (kumaConsecutiveFailures >= config.failureThreshold) {
      hostDown = true;
      hostDownSinceMs = hostDownSinceMs ?? kumaFirstFailedAtMs;
      if (!notifiedHostDown) {
        notifiedHostDown = true;
        events.push({
          source: config.source,
          externalId: `kuma-host-down:${node.nodeId}:${String(hostDownSinceMs)}`,
          kind: "kuma.host.down",
          severity: "critical",
          correlationKey: `kuma:host:${node.nodeId}`,
          hostNode: node.nodeId,
          title: `生产服务器「${node.nodeLabel}」连接中断`,
          summary: `连续 ${String(kumaConsecutiveFailures)} 次无法连接该生产服务器本机监控端点，请优先排查主机电源、网络或跨机隧道。`,
          occurredAt: nowIso,
          attributes: {
            reason: "kuma_unreachable",
            errorKind: observation.errorKind,
            consecutiveFailures: kumaConsecutiveFailures,
            downSince: new Date(hostDownSinceMs).toISOString(),
          },
        });
      }
    }

    return {
      nextState: {
        ...prevState,
        kumaConsecutiveFailures,
        kumaFirstFailedAtMs,
        hostDown,
        hostDownSinceMs,
        notifiedHostDown,
      },
      events,
    };
  }

  // Kuma 状态页拉取成功：逐服务更新防抖计数并收集本拍已恢复的已告警单服务
  const nextServices: Record<string, KumaServiceRuntimeState> = { ...prevState.services };
  const pendingServiceRecoveries: KumaBridgeIngestEvent[] = [];

  for (const monitor of observation.monitors) {
    const mapped = node.services.find(
      (s) => s.monitorId === monitor.id || s.monitorId === monitor.name,
    );
    const serviceKey = mapped?.projectSlug ?? normalizeServiceKey(monitor.id);
    const serviceLabel = mapped?.label ?? monitor.name;
    const prevSvc = nextServices[serviceKey];
    const slugField = mapped?.projectSlug === undefined ? {} : { projectSlug: mapped.projectSlug };

    if (monitor.status === "down") {
      const consecutiveFailures = (prevSvc?.consecutiveFailures ?? 0) + 1;
      const firstFailedAtMs = prevSvc?.firstFailedAtMs ?? nowMs;
      const confirmedDown =
        (prevSvc?.confirmedDown ?? false) || consecutiveFailures >= config.failureThreshold;
      nextServices[serviceKey] = {
        serviceKey,
        serviceLabel,
        ...slugField,
        consecutiveFailures,
        firstFailedAtMs,
        confirmedDown,
        downSinceMs: confirmedDown ? (prevSvc?.downSinceMs ?? firstFailedAtMs) : null,
        notifiedServiceDown: prevSvc?.notifiedServiceDown ?? false,
      };
    } else if (monitor.status === "up") {
      if (prevSvc?.confirmedDown === true && prevSvc.notifiedServiceDown) {
        const downSince = prevSvc.downSinceMs ?? nowMs;
        const durationSeconds = Math.max(1, Math.round((nowMs - downSince) / 1000));
        const humanDuration = formatHumanDuration(durationSeconds);
        const correlationKey = `kuma:service:${node.nodeId}:${serviceKey}`;
        pendingServiceRecoveries.push({
          source: config.source,
          externalId: `kuma-recovered:${correlationKey}:${String(downSince)}`,
          kind: "kuma.service.recovered",
          severity: "info",
          correlationKey,
          hostNode: node.nodeId,
          ...(prevSvc.projectSlug === undefined ? {} : { projectSlug: prevSvc.projectSlug }),
          title: `生产节点 ${node.nodeLabel} 服务「${serviceLabel}」已恢复正常（持续 ${humanDuration}）`,
          summary: `生产节点「${node.nodeLabel}」上的服务「${serviceLabel}」探活恢复绿灯，本次掉线持续 ${humanDuration}。`,
          occurredAt: nowIso,
          attributes: {
            durationSeconds,
            downSince: new Date(downSince).toISOString(),
            recoveredAt: nowIso,
            serviceKey,
            serviceLabel,
          },
        });
      }
      nextServices[serviceKey] = {
        serviceKey,
        serviceLabel,
        ...slugField,
        consecutiveFailures: 0,
        firstFailedAtMs: null,
        confirmedDown: false,
        downSinceMs: null,
        notifiedServiceDown: false,
      };
    } else if (prevSvc === undefined) {
      nextServices[serviceKey] = {
        serviceKey,
        serviceLabel,
        ...slugField,
        consecutiveFailures: 0,
        firstFailedAtMs: null,
        confirmedDown: false,
        downSinceMs: null,
        notifiedServiceDown: false,
      };
    }
  }

  events.push(...pendingServiceRecoveries);

  const confirmedDownList = Object.values(nextServices).filter((s) => s.confirmedDown);
  const mergeThreshold = node.hostMergeThreshold ?? config.hostMergeThreshold;

  // 条件 B：同机 >= hostMergeThreshold 个服务同时确认掉线 → 合并为 1 条整机级告警，抑制单服务刷屏
  if (confirmedDownList.length >= mergeThreshold) {
    const earliestMs = Math.min(...confirmedDownList.map((s) => s.downSinceMs ?? nowMs));
    const hostDownSinceMs = prevState.hostDown
      ? (prevState.hostDownSinceMs ?? earliestMs)
      : earliestMs;
    let notifiedHostDown = prevState.notifiedHostDown;
    if (!notifiedHostDown) {
      notifiedHostDown = true;
      const sampleNames = confirmedDownList
        .slice(0, 5)
        .map((s) => s.serviceLabel)
        .join("、");
      events.push({
        source: config.source,
        externalId: `kuma-host-down:${node.nodeId}:${String(hostDownSinceMs)}`,
        kind: "kuma.host.down",
        severity: "critical",
        correlationKey: `kuma:host:${node.nodeId}`,
        hostNode: node.nodeId,
        title: `生产服务器「${node.nodeLabel}」连接中断`,
        summary: `该生产服务器同时有 ${String(confirmedDownList.length)} 个托管服务无响应（含：${sampleNames}），已自动合并为整机级告警防刷屏。`,
        occurredAt: nowIso,
        attributes: {
          reason: "multi_service_outage",
          affectedCount: confirmedDownList.length,
          affectedServices: confirmedDownList.map((s) => s.serviceKey),
          downSince: new Date(hostDownSinceMs).toISOString(),
        },
      });
    }
    return {
      nextState: {
        nodeId: node.nodeId,
        kumaConsecutiveFailures: 0,
        kumaFirstFailedAtMs: null,
        hostDown: true,
        hostDownSinceMs,
        notifiedHostDown,
        services: nextServices,
      },
      events,
    };
  }

  // 先前处于整机离线合并态：仅当掉线服务数降至 0 时才宣告整机恢复
  if (prevState.hostDown) {
    if (confirmedDownList.length === 0) {
      if (prevState.notifiedHostDown) {
        const downSince = prevState.hostDownSinceMs ?? nowMs;
        const durationSeconds = Math.max(1, Math.round((nowMs - downSince) / 1000));
        const humanDuration = formatHumanDuration(durationSeconds);
        const correlationKey = `kuma:host:${node.nodeId}`;
        events.push({
          source: config.source,
          externalId: `kuma-recovered:${correlationKey}:${String(downSince)}`,
          kind: "kuma.host.recovered",
          severity: "info",
          correlationKey,
          hostNode: node.nodeId,
          title: `生产服务器「${node.nodeLabel}」连接已恢复正常（持续 ${humanDuration}）`,
          summary: `生产服务器「${node.nodeLabel}」监控端点与托管服务已全部恢复正常，本次连接中断持续 ${humanDuration}。`,
          occurredAt: nowIso,
          attributes: {
            durationSeconds,
            downSince: new Date(downSince).toISOString(),
            recoveredAt: nowIso,
          },
        });
      }
      return {
        nextState: {
          nodeId: node.nodeId,
          kumaConsecutiveFailures: 0,
          kumaFirstFailedAtMs: null,
          hostDown: false,
          hostDownSinceMs: null,
          notifiedHostDown: false,
          services: nextServices,
        },
        events,
      };
    }
    return {
      nextState: {
        ...prevState,
        kumaConsecutiveFailures: 0,
        kumaFirstFailedAtMs: null,
        services: nextServices,
      },
      events,
    };
  }

  // 常规单服务掉线：逐条推送 kuma.service.down
  for (const svc of confirmedDownList) {
    if (svc.notifiedServiceDown) continue;
    const downSince = svc.downSinceMs ?? nowMs;
    const correlationKey = `kuma:service:${node.nodeId}:${svc.serviceKey}`;
    events.push({
      source: config.source,
      externalId: `kuma-svc-down:${node.nodeId}:${svc.serviceKey}:${String(downSince)}`,
      kind: "kuma.service.down",
      severity: "critical",
      correlationKey,
      hostNode: node.nodeId,
      ...(svc.projectSlug === undefined ? {} : { projectSlug: svc.projectSlug }),
      title: `生产节点 ${node.nodeLabel} 上的服务「${svc.serviceLabel}」连续两次探测无响应`,
      summary: `生产节点「${node.nodeLabel}」上的服务「${svc.serviceLabel}」已连续 ${String(svc.consecutiveFailures)} 次探测失败，请排查服务进程与近期变更。`,
      occurredAt: nowIso,
      attributes: {
        serviceKey: svc.serviceKey,
        serviceLabel: svc.serviceLabel,
        ...(svc.projectSlug === undefined ? {} : { projectSlug: svc.projectSlug }),
        consecutiveFailures: svc.consecutiveFailures,
        downSince: new Date(downSince).toISOString(),
      },
    });
    nextServices[svc.serviceKey] = { ...svc, notifiedServiceDown: true };
  }

  return {
    nextState: {
      nodeId: node.nodeId,
      kumaConsecutiveFailures: 0,
      kumaFirstFailedAtMs: null,
      hostDown: false,
      hostDownSinceMs: null,
      notifiedHostDown: false,
      services: nextServices,
    },
    events,
  };
}
