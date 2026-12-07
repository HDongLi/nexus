import type { PreviewRelayTuning } from "@nexus/preview-relay";
import { join } from "node:path";
import { z } from "zod";

/**
 * 服务端预览中继模块环境变量字段与调参换算辅助（设计 D2，2026-12-07）。
 * 沿用 config-backup.ts 与 config-ai-gateway.ts 先例，守住 config.ts ≤ 400 行（铁律 8）。
 */

const boundedIntEnv = (min: number, max: number, fallback: number) =>
  z.preprocess(
    (value) =>
      value === undefined
        ? fallback
        : typeof value === "string" && value.trim() === ""
          ? Number.NaN
          : value,
    z.coerce.number().int().min(min).max(max),
  );

export const previewRelayEnvFields = {
  /** 预览运行目录与日志根目录。缺省 `<DATA_DIR>/previews`，留空报错。 */
  PREVIEW_ROOT: z.string().min(1).optional(),
  /** 回环端口池起点（1024..65500，缺省 19100）。 */
  PREVIEW_PORT_MIN: boundedIntEnv(1024, 65500, 19100),
  /** 回环端口池终点（1024..65535，缺省 19299；须 ≥ PREVIEW_PORT_MIN + 15）。 */
  PREVIEW_PORT_MAX: boundedIntEnv(1024, 65535, 19299),
  /** 全平台并发活跃预览实例上限（1..64，缺省 8）。 */
  PREVIEW_MAX_INSTANCES: boundedIntEnv(1, 64, 8),
  /** 空闲自动回收超时分钟数（5..480，缺省 30）。 */
  PREVIEW_IDLE_TIMEOUT_MINUTES: boundedIntEnv(5, 480, 30),
  /** 可选构建命令单次超时秒数（10..900，缺省 300）。 */
  PREVIEW_BUILD_TIMEOUT_SECONDS: boundedIntEnv(10, 900, 300),
  /** 健康探活就绪超时秒数（5..300，缺省 90）。 */
  PREVIEW_READY_TIMEOUT_SECONDS: boundedIntEnv(5, 300, 90),
  /** `/preview/{slug}/*` 单次请求体上限 MiB（1..128，缺省 20）。 */
  PREVIEW_MAX_BODY_MIB: boundedIntEnv(1, 128, 20),
};

/** 预览运行根目录的缺省值：数据目录下的 previews。 */
export function defaultPreviewRoot(dataDir: string): string {
  return join(dataDir, "previews");
}

/** 联合校验端口池跨度至少包含 16 个端口（设计 D2「配置拆分」）。 */
export function validatePreviewPortRange(portMin: number, portMax: number): void {
  if (portMax < portMin + 15) {
    throw new Error(
      `环境变量不合法：\nPREVIEW_PORT_MAX: 必须大于等于 PREVIEW_PORT_MIN + 15（当前 ${String(portMin)}..${String(portMax)}）`,
    );
  }
}

export interface PreviewRelayTuningConfig {
  PREVIEW_PORT_MIN: number;
  PREVIEW_PORT_MAX: number;
  PREVIEW_MAX_INSTANCES: number;
  PREVIEW_IDLE_TIMEOUT_MINUTES: number;
  PREVIEW_BUILD_TIMEOUT_SECONDS: number;
  PREVIEW_READY_TIMEOUT_SECONDS: number;
  PREVIEW_MAX_BODY_MIB: number;
}

/** 预览环境变量换算成模块调参形状（毫秒与字节）。 */
export function previewRelayTuningOf(
  config: PreviewRelayTuningConfig,
): Partial<PreviewRelayTuning> {
  return {
    portMin: config.PREVIEW_PORT_MIN,
    portMax: config.PREVIEW_PORT_MAX,
    maxInstances: config.PREVIEW_MAX_INSTANCES,
    idleTimeoutMs: config.PREVIEW_IDLE_TIMEOUT_MINUTES * 60_000,
    buildTimeoutMs: config.PREVIEW_BUILD_TIMEOUT_SECONDS * 1_000,
    readyTimeoutMs: config.PREVIEW_READY_TIMEOUT_SECONDS * 1_000,
    maxBodyBytes: config.PREVIEW_MAX_BODY_MIB * 1024 * 1024,
  };
}
