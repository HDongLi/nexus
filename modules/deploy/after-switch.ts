import type { Declaration } from "./declaration.ts";
import { runRemote, type RemoteScope, type UnitScope } from "./commands.ts";
import { SCRIPTS, unitNameOf } from "./remote.ts";
import { LINGER_REASON, StepFailure, isBusFailure, parseHealthOutput } from "./sentences.ts";
import type { DeployContext } from "./shared.ts";
import { digestOf, renderUnit } from "./unit.ts";

/**
 * 切过去之后的三件事（设计 06b「七步」的重启、健康检查两步；规格 RL-44）：写服务单元、重启、健康检查。
 * 正常流程的重启和健康检查两步、失败之后的自动回退、启动对账的「已切换」那一种，三处都走这里的同一段，
 * 只是给的声明不同（这次要发的、上一次发成的）。这里不改发布记录的状态，也不写步骤日志——那是调用方的事。
 * 时限由调用方给（各自那一步的时限减去已经用掉的），信号也是（回退用只在关停时才中止的那一条）。
 */

/**
 * 写服务单元（规格 RL-44）：按这个提交的声明生成全文、算散列，和 knownDigest（绑定上记的、上次写上服务器的）不同才写
 * （换文件、daemon-reload、enable），一样不发这条命令。写了就把新散列记到绑定上；回的是现在服务器上的散列——
 * 回退重写单元时也走这里，散列始终和服务器上的一致。
 * 写不上：连不上用户级的总线是没有 linger，别的是「服务单元写不上」。
 */
export async function ensureUnit(
  ctx: DeployContext,
  scope: UnitScope,
  knownDigest: string,
  declaration: Declaration,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<string> {
  const unit = renderUnit({ appRoot: scope.appRoot, projectId: scope.projectId, declaration });
  const digest = digestOf(unit);
  if (digest === knownDigest) return digest;
  const result = await runRemote(
    ctx,
    scope,
    SCRIPTS.unit,
    [unitNameOf(scope.projectId), unit],
    timeoutMs,
    signal,
  );
  if (result.exitCode !== 0) {
    throw new StepFailure(isBusFailure(result.stderr) ? LINGER_REASON : "服务单元写不上");
  }
  await ctx.deps.db.transaction((tx) => ctx.deps.repo.setUnitDigest(tx, scope.bindingId, digest));
  return digest;
}

/** 重启这个工程的服务。没成：没有 linger 那句，或者「服务重启没有成」。 */
export async function restartService(
  ctx: DeployContext,
  scope: RemoteScope,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  const result = await runRemote(
    ctx,
    scope,
    SCRIPTS.restart,
    [unitNameOf(scope.projectId)],
    timeoutMs,
    signal,
  );
  if (result.exitCode !== 0) {
    throw new StepFailure(isBusFailure(result.stderr) ? LINGER_REASON : "服务重启没有成");
  }
}

/** 健康检查那支命令带回的两样：第几秒通过的、自报的版本。 */
export interface HealthResult {
  seconds: number;
  version: string;
}

/**
 * 健康检查：服务器上一条命令自己循环（每 2 秒探一次，至多 58 秒，裁决第 3 题）。回 200 带回第几秒和自报的版本；
 * 读不出版本就是空串（探到 200 就是通过，规格 RL-44）。不回：「健康检查 N 秒内没有回 200」。
 */
export async function checkHealth(
  ctx: DeployContext,
  scope: RemoteScope,
  declaration: Declaration,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<HealthResult> {
  const result = await runRemote(
    ctx,
    scope,
    SCRIPTS.health,
    [String(declaration.port), declaration.healthPath],
    timeoutMs,
    signal,
  );
  const parsed = result.exitCode === 0 ? parseHealthOutput(result.stdout) : undefined;
  if (parsed === undefined) {
    throw new StepFailure(`健康检查 ${Math.round(timeoutMs / 1_000)} 秒内没有回 200`);
  }
  return parsed;
}
