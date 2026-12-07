import { join } from "node:path";
import { z } from "zod";

/**
 * 备份模块环境变量字段与换算辅助（2026-12-07 rebase 到 main 拆出：P1 OIDC 与 P3 备份合入后 config.ts 贴近 400 行上限，铁律 8）。
 * config.ts 原样展开字段并转出 defaultBackupRoot / backupTuningOf，外部调用方不变。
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

const booleanEnv = (fallback: boolean) =>
  z
    .enum(["true", "false", "1", "0"])
    .optional()
    .transform((value) => (value === undefined ? fallback : value === "true" || value === "1"));

export const backupEnvFields = {
  /** 平台本机注册表快照根目录（规格 BK-09；设计 P3「环境变量配置」）。不给是 `<DATA_DIR>/backups`，留空报错。 */
  BACKUP_ROOT: z.string().min(1).optional(),
  /** 是否开启进程内每日定时备份（规格 BK-10，缺省 true）。 */
  BACKUP_AUTO_ENABLED: booleanEnv(true),
  /** 每日定时备份小时（0..23，缺省 4）。 */
  BACKUP_SCHEDULE_HOUR: boundedIntEnv(0, 23, 4),
  /** 每日定时备份分钟（0..59，缺省 33，沿用旧 04:33）。 */
  BACKUP_SCHEDULE_MINUTE: boundedIntEnv(0, 59, 33),
  /** 每个 (bindingId, declaredPath) 远端保留份数（1..30，缺省 2，规格 BK-08）。 */
  BACKUP_KEEP_COUNT: boundedIntEnv(1, 30, 2),
  /** 平台本机注册表快照保留份数（1..90，缺省 14，规格 BK-09）。 */
  BACKUP_REGISTRY_KEEP_COUNT: boundedIntEnv(1, 90, 14),
  /** 新鲜度警线小时数（1..720，缺省 26，与 DM-51 一致，规格 BK-13）。 */
  BACKUP_STALE_HOURS: boundedIntEnv(1, 720, 26),
};

/** 备份本机快照根目录的缺省值：数据目录下的 backups（设计 P3「环境变量配置」）。 */
export function defaultBackupRoot(dataDir: string): string {
  return join(dataDir, "backups");
}

export interface BackupTuningConfig {
  BACKUP_AUTO_ENABLED: boolean;
  BACKUP_SCHEDULE_HOUR: number;
  BACKUP_SCHEDULE_MINUTE: number;
  BACKUP_KEEP_COUNT: number;
  BACKUP_REGISTRY_KEEP_COUNT: number;
  BACKUP_STALE_HOURS: number;
}

/** 备份配置项换算成备份模块调参形状。 */
export function backupTuningOf(config: BackupTuningConfig): {
  autoEnabled: boolean;
  scheduleHour: number;
  scheduleMinute: number;
  keepCount: number;
  registryKeepCount: number;
  staleThresholdHours: number;
} {
  return {
    autoEnabled: config.BACKUP_AUTO_ENABLED,
    scheduleHour: config.BACKUP_SCHEDULE_HOUR,
    scheduleMinute: config.BACKUP_SCHEDULE_MINUTE,
    keepCount: config.BACKUP_KEEP_COUNT,
    registryKeepCount: config.BACKUP_REGISTRY_KEEP_COUNT,
    staleThresholdHours: config.BACKUP_STALE_HOURS,
  };
}
