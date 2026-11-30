// 试用启动器的记录文件 <数据目录>/trial.json（T-0057，2026-11-30）。
// 里面只记事实，不记口令：管理员建没建、演示数据灌没灌、上一次起服务时的端口和进程号（停止器靠它）。
// 数据目录不入仓。读和校验是纯函数，写落盘；读写都走这一个文件，别处不自己拼。
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export interface Running {
  apiPort: number;
  webPort: number;
  /** 后端和页面两个进程的进程号。 */
  apiPid: number;
  webPid: number;
  /** tools/dev.ts 那个进程（两个进程的父亲），停止器核对「是不是自己人」时用。 */
  launcherPid: number;
  startedAt: string;
  /** 停止器动手之前先记这一笔：启动器看到两个进程没了时，靠它分清「是被 stop.bat 停的」和「自己倒了」（2026-11-30 实弹加）。 */
  stopRequested?: boolean;
  /**
   * 停下的时刻：有它就是已经停了。这一节停了不删——端口还要给重置口令那一头当「服务还在不在」的证据
   * （2026-11-30 实弹：Windows 上停服务是按进程树结束，库目录里会留着 postmaster.pid，那个文件说明不了库还在被用）。
   */
  stoppedAt?: string;
}

export interface TrialRecord {
  version: 1;
  /** 第一个管理员已经建好。没有这一节就是还没建过。 */
  admin?: { username: string; createdAt: string };
  /** 演示数据灌过没有：灌过就不再灌（只在首次启动灌一次）。 */
  seed?: { at: string; ok: boolean; failed: string[] };
  /** 最近一次起服务的现场。停了不删，只记上 stoppedAt（见 Running）；在不在跑用 isRunning 问。 */
  running?: Running;
}

export type Parsed = { ok: true; value: TrialRecord } | { ok: false; reason: string };

const isInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value);
const isPort = (value: unknown): boolean => isInt(value) && value >= 1 && value <= 65535;
/** 进程号：正整数；0 是「没查到」（查端口归属的命令不在时），停止器本来也不靠它，靠端口。 */
const isPid = (value: unknown): boolean => isInt(value) && value >= 0;
const isTime = (value: unknown): boolean =>
  typeof value === "string" && !Number.isNaN(new Date(value).getTime());
const isStrings = (value: unknown): boolean =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/** 校验一份记录的原文。不是 JSON、不是对象、版本不对、哪一节不合形，都是 ok 假（纯函数）。 */
export function parseRecord(text: string): Parsed {
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    return { ok: false, reason: "不是合法的 JSON" };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: "最外层不是一个对象" };
  }
  const record = raw as Record<string, unknown>;
  if (record.version !== 1) return { ok: false, reason: "version 不是 1" };
  const admin = record.admin;
  if (admin !== undefined) {
    if (typeof admin !== "object" || admin === null) {
      return { ok: false, reason: "admin 不是一个对象" };
    }
    const a = admin as Record<string, unknown>;
    if (typeof a.username !== "string" || !isTime(a.createdAt)) {
      return { ok: false, reason: "admin 的 username 或 createdAt 不合形" };
    }
  }
  const seed = record.seed;
  if (
    seed !== undefined &&
    (typeof seed !== "object" ||
      seed === null ||
      !isTime((seed as Record<string, unknown>).at) ||
      typeof (seed as Record<string, unknown>).ok !== "boolean" ||
      !isStrings((seed as Record<string, unknown>).failed))
  ) {
    return { ok: false, reason: "seed 不合形" };
  }
  const running = record.running;
  if (running !== undefined) {
    if (typeof running !== "object" || running === null) {
      return { ok: false, reason: "running 不是一个对象" };
    }
    const r = running as Record<string, unknown>;
    if (
      !isPort(r.apiPort) ||
      !isPort(r.webPort) ||
      !isPid(r.apiPid) ||
      !isPid(r.webPid) ||
      !isPid(r.launcherPid) ||
      !isTime(r.startedAt) ||
      (r.stopRequested !== undefined && typeof r.stopRequested !== "boolean") ||
      (r.stoppedAt !== undefined && !isTime(r.stoppedAt))
    ) {
      return { ok: false, reason: "running 的端口、进程号或 startedAt 不合形" };
    }
  }
  // 认得的键原样带出去；多出来的键丢掉（记录文件只有启动器自己写，多出来的多半是将来版本留下的）。
  return {
    ok: true,
    value: {
      version: 1,
      ...(admin === undefined ? {} : { admin: admin as NonNullable<TrialRecord["admin"]> }),
      ...(seed === undefined ? {} : { seed: seed as NonNullable<TrialRecord["seed"]> }),
      ...(running === undefined ? {} : { running: running as Running }),
    },
  };
}

export function recordFile(dataDir: string): string {
  return join(dataDir, "trial.json");
}

/** 读记录；文件不在就是空记录（首次启动）。在但读不出来，交回原因，由调用方决定怎么办。 */
export async function readRecord(dataDir: string): Promise<Parsed> {
  let text: string;
  try {
    text = await readFile(recordFile(dataDir), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT")
      return { ok: true, value: { version: 1 } };
    return { ok: false, reason: `读不出来：${String(err)}` };
  }
  return parseRecord(text);
}

export async function writeRecord(dataDir: string, record: TrialRecord): Promise<void> {
  const file = recordFile(dataDir);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(record, null, 2)}\n`, "utf8");
}

/** 停止器动手之前的记号。 */
export function withStopRequested(record: TrialRecord): TrialRecord {
  const running = record.running;
  if (running === undefined) return record;
  return { ...record, running: { ...running, stopRequested: true } };
}

/** 服务在不在跑：起过、而且还没记下停下的时刻。 */
export function isRunning(record: TrialRecord): boolean {
  return record.running !== undefined && record.running.stoppedAt === undefined;
}

/** 记下「停了」。没起过就不动。 */
export function markStopped(record: TrialRecord, at: string): TrialRecord {
  const running = record.running;
  if (running === undefined) return record;
  return { ...record, running: { ...running, stoppedAt: at } };
}

/** 首次启动：管理员还没建过（记录里没有 admin 那一节）。建过就不再建号、不再显示口令。 */
export function isFirstRun(record: TrialRecord): boolean {
  return record.admin === undefined;
}

/** 演示数据灌过没有：灌过（哪怕有一步没成）就不再灌，只在首次启动灌一次。 */
export function seedDone(record: TrialRecord): boolean {
  return record.seed !== undefined;
}
