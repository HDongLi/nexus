import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { backupTuningOf, defaultBackupRoot, loadConfig } from "./config.ts";

describe("备份环境变量配置（设计 P3「环境变量配置」）", () => {
  it("缺省值正确且 BACKUP_ROOT 跟随 DATA_DIR", () => {
    const cfg = loadConfig({});
    expect(cfg.BACKUP_ROOT).toBe(join(".data", "backups"));
    expect(defaultBackupRoot("/srv/nexus")).toBe(join("/srv/nexus", "backups"));
    expect(loadConfig({ DATA_DIR: "/srv/nexus" }).BACKUP_ROOT).toBe(join("/srv/nexus", "backups"));
    expect(cfg.BACKUP_AUTO_ENABLED).toBe(true);
    expect(cfg.BACKUP_SCHEDULE_HOUR).toBe(4);
    expect(cfg.BACKUP_SCHEDULE_MINUTE).toBe(33);
    expect(cfg.BACKUP_KEEP_COUNT).toBe(2);
    expect(cfg.BACKUP_REGISTRY_KEEP_COUNT).toBe(14);
    expect(cfg.BACKUP_STALE_HOURS).toBe(26);
    expect(backupTuningOf(cfg)).toEqual({
      autoEnabled: true,
      scheduleHour: 4,
      scheduleMinute: 33,
      keepCount: 2,
      registryKeepCount: 14,
      staleThresholdHours: 26,
    });
  });

  it("显式配置覆盖缺省值并正确换算", () => {
    const cfg = loadConfig({
      BACKUP_ROOT: "/srv/custom-backups",
      BACKUP_AUTO_ENABLED: "false",
      BACKUP_SCHEDULE_HOUR: "0",
      BACKUP_SCHEDULE_MINUTE: "59",
      BACKUP_KEEP_COUNT: "30",
      BACKUP_REGISTRY_KEEP_COUNT: "90",
      BACKUP_STALE_HOURS: "720",
    });
    expect(cfg.BACKUP_ROOT).toBe("/srv/custom-backups");
    expect(backupTuningOf(cfg)).toEqual({
      autoEnabled: false,
      scheduleHour: 0,
      scheduleMinute: 59,
      keepCount: 30,
      registryKeepCount: 90,
      staleThresholdHours: 720,
    });
  });

  it("非法或越界配置在启动即拒绝并点名变量名", () => {
    expect(() => loadConfig({ BACKUP_ROOT: "" })).toThrow(/BACKUP_ROOT/);
    expect(() => loadConfig({ BACKUP_AUTO_ENABLED: "yes" })).toThrow(/BACKUP_AUTO_ENABLED/);
    for (const [key, badValues] of [
      ["BACKUP_SCHEDULE_HOUR", ["-1", "24", "4.5", "abc", ""]],
      ["BACKUP_SCHEDULE_MINUTE", ["-1", "60", "3.2", "abc", ""]],
      ["BACKUP_KEEP_COUNT", ["0", "31", "2.5", "abc", ""]],
      ["BACKUP_REGISTRY_KEEP_COUNT", ["0", "91", "1.5", "abc", ""]],
      ["BACKUP_STALE_HOURS", ["0", "721", "1.2", "abc", ""]],
    ] as const) {
      for (const value of badValues) {
        expect(() => loadConfig({ [key]: value }), `${key}=${value}`).toThrow(new RegExp(key));
      }
    }
  });
});
