import type { UnansweredReason } from "./events.ts";
import { readRecent } from "./recent.ts";
import type { ConfigValues } from "./rules.ts";
import { LIMITS, type InspectionRecordShape, type InspectionStatusShape } from "./schemas.ts";
import type { InspectionContext } from "./shared.ts";

/**
 * 状态（规格 IN-15、IN-16、IN-35；设计 12「形状」的 InspectionStatus）：三块怎么拼。
 * 状态读**不探**：配置读快照（和库里那一行一致：写者只有本模块，提交之后才换快照），探活和没答上是进程里的状态，
 * 最近记录是事件日志的投影。一句库都不写、一个请求都不发。
 */
export interface StatusParts {
  config: ConfigValues;
  /** 启动时凭据非空就是真（环境变量在不在）。 */
  credentialSet: boolean;
  probe: {
    alive: "unknown" | "up" | "down";
    aliveCheckedAt: Date | undefined;
    backend: string;
  };
  lastUnanswered: { at: Date; reason: UnansweredReason } | undefined;
  recent: readonly InspectionRecordShape[];
}

const isoOrEmpty = (value: Date | undefined): string =>
  value === undefined ? "" : value.toISOString();

/** 三块拼成接口上的形状（纯函数）：没有的值一律是空串或 null。 */
export function buildStatus(parts: StatusParts): InspectionStatusShape {
  return {
    config: {
      enabled: parts.config.enabled,
      model: {
        enabled: parts.config.modelEnabled,
        url: parts.config.url,
        timeoutMs: parts.config.timeoutMs,
        threshold: parts.config.threshold,
      },
    },
    model: {
      credentialSet: parts.credentialSet,
      alive: parts.probe.alive,
      aliveCheckedAt: isoOrEmpty(parts.probe.aliveCheckedAt),
      backend: parts.probe.backend,
      lastUnanswered:
        parts.lastUnanswered === undefined
          ? null
          : { at: parts.lastUnanswered.at.toISOString(), reason: parts.lastUnanswered.reason },
    },
    recent: [...parts.recent],
  };
}

/** 读状态：一句库都不写、一个请求都不发（规格 IN-16「读状态只回上一次的结果」）。 */
export async function readStatus(
  ctx: InspectionContext,
  parts: Omit<StatusParts, "recent">,
): Promise<InspectionStatusShape> {
  const recent = await readRecent(ctx.deps.eventLog, LIMITS.recentMax);
  return buildStatus({ ...parts, recent });
}
