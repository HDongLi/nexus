import type { TimerHandle, Timers } from "@nexus/timers";
import type { BackupScheduleInfoShape } from "./schemas.ts";

/**
 * 进程内每日定时备份调度（规格 BK-10；设计 P3「scheduler.ts」）。
 * 经 @nexus/timers 预约每日 hour:minute（默认 04:33），运行收场后预约下一日；
 * 触发时若已有任务在跑由调用方记录告警并顺延至下一日，不重叠执行；关停时清除定时器。
 */

/** 计算下一次每日 hour:minute 时刻（严格晚于 now，避免同刻重复触发）。 */
export function nextScheduledRunAt(now: Date, hour: number, minute: number): Date {
  const candidate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0);
  if (candidate.getTime() <= now.getTime()) {
    candidate.setDate(candidate.getDate() + 1);
  }
  return candidate;
}

export interface BackupSchedulerLog {
  warn(info: Record<string, unknown>, message: string): void;
  error(info: Record<string, unknown>, message: string): void;
}

export interface BackupSchedulerDeps {
  timers: Timers;
  now: () => Date;
  enabled: boolean;
  hour: number;
  minute: number;
  trigger: () => Promise<void>;
  log: BackupSchedulerLog;
}

export interface BackupScheduler {
  start(): void;
  stop(): void;
  info(): BackupScheduleInfoShape;
  state(): { scheduled: boolean; running: boolean; stopped: boolean };
}

export function createBackupScheduler(deps: BackupSchedulerDeps): BackupScheduler {
  let handle: TimerHandle | undefined;
  let nextAt: Date | undefined;
  let running = false;
  let stopped = false;

  const scheduleNext = (): void => {
    if (!deps.enabled || stopped || handle !== undefined) return;
    const current = deps.now();
    const target = nextScheduledRunAt(current, deps.hour, deps.minute);
    const delayMs = Math.max(1, target.getTime() - current.getTime());
    nextAt = target;
    handle = deps.timers.set(() => {
      handle = undefined;
      nextAt = undefined;
      if (stopped) return;
      running = true;
      void deps
        .trigger()
        .catch((err: unknown) => {
          deps.log.error({ err }, "定时备份触发失败");
        })
        .finally(() => {
          running = false;
          if (!stopped) scheduleNext();
        });
    }, delayMs);
  };

  return {
    start() {
      if (!deps.enabled || stopped) return;
      scheduleNext();
    },
    stop() {
      stopped = true;
      if (handle !== undefined) {
        deps.timers.clear(handle);
        handle = undefined;
      }
      nextAt = undefined;
    },
    info() {
      return {
        enabled: deps.enabled,
        hour: deps.hour,
        minute: deps.minute,
        nextRunAt: nextAt === undefined ? "" : nextAt.toISOString(),
      };
    },
    state() {
      return { scheduled: handle !== undefined, running, stopped };
    },
  };
}
