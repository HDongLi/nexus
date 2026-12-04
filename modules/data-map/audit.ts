import { ExecutorError, type CommandResult } from "@nexus/servers";
import type { BindingShape } from "@nexus/deploy";
import { readTopLevelNames } from "./declaration.ts";
import { loggableError, setupProblem } from "./measure.ts";
import {
  AUDIT_CAP_MULTIPLIER,
  AUDIT_SCRIPT,
  AUDIT_WHITELIST,
  LIST_SEPARATOR,
  remoteCommand,
} from "./remote.ts";
import { AUDIT_SENTENCES, problemOf } from "./sentences.ts";
import type { DataMapContext, Round } from "./shared.ts";
import type { AuditFinding, AuditShape } from "./schemas.ts";

/**
 * 审计轮的一台服务器（规格 DM-40 到 DM-44；设计 13「审计那一台」，2026-12-04 T-0097）：自成一轮（裁决 2）。
 * ① 配置和测量同一套判法（没钥匙、没档案、没根目录）：reason 是「完整性检查没有量成：」加那一句，发现留着；
 * ② 读发成那个提交顶层的名字（git ls-tree，只读）；读不出只影响这一处：reason 是「文件清单读不出来」，发现留着，不进命令；
 * ③ 一条 AUDIT_SCRIPT 问完；④ 命令成了 checkedAt 是现在、findings 按体积降序、reason 空（有一行 unreadable 时是
 *    「有的目录量不到」）；nocurrent 是「发布目录不在了」；执行器拒绝时 reason 带那一句，checkedAt 和 findings 留着上一轮的（DM-44 勘误）；
 *    输出不是空的却一行都读不出也是这一种（只换 reason），有行被丢、其余读出了时 reason 里说明有的结果读不懂（2026-12-04 审查 D-02）；
 * ⑤ 先读上一轮的行、同一个事务里写每个落点的 audit（只动这一列）。
 */

/** 审计输出的一行（设计 13「审计脚本」）。 */
export interface AuditLine {
  group: number;
  kind: "nocurrent" | "finding" | "unreadable";
  name: string;
  sizeBytes: number;
}

const isDigits = (value: string | undefined): boolean => /^\d+$/.test(value ?? "");

/**
 * 审计的输出怎么读（纯函数）：`组号 nocurrent`、`组号 finding 名字 字节`、`组号 unreadable 名字` 三种行；
 * 别的都是读不懂——丢弃、交给 onDropped 记日志。字节按封顶夹住（规格 DM-41 勘误：记下的结果不超过阈值的四倍）。
 */
export function parseAuditOutput(
  stdout: string,
  capBytes: number,
  onDropped: (line: string) => void,
): AuditLine[] {
  const lines: AuditLine[] = [];
  for (const raw of stdout.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line.trim() === "") continue;
    const parts = line.split("\t");
    const [group, kind, name, size] = parts;
    const groupOk = group !== undefined && isDigits(group);
    if (groupOk && kind === "nocurrent" && parts.length === 2) {
      lines.push({ group: Number(group), kind, name: "", sizeBytes: 0 });
    } else if (groupOk && kind === "unreadable" && parts.length === 3 && name !== undefined) {
      lines.push({ group: Number(group), kind, name, sizeBytes: 0 });
    } else if (
      groupOk &&
      kind === "finding" &&
      parts.length === 4 &&
      name !== undefined &&
      size !== undefined &&
      isDigits(size)
    ) {
      lines.push({ group: Number(group), kind, name, sizeBytes: Math.min(Number(size), capBytes) });
    } else {
      onDropped(raw);
    }
  }
  return lines;
}

/**
 * 一处落点的 audit（规格的三个键）由它那一组的行、上一轮的、这一轮的时刻拼出来（纯函数）：
 * 成了——findings 是这一轮的（体积大的在前）、checkedAt 是现在；有 unreadable 行时 reason 说有的目录量不到；
 * droppedLines 大于 0 是这条命令的输出里有读不懂的行（归不到哪一组）：reason 里再说一句有的结果读不懂（2026-12-04 审查 D-02）；
 * nocurrent——完整性检查没有做：checkedAt 和 findings 留着上一轮的。
 */
export function auditOf(
  lines: readonly AuditLine[],
  group: number,
  previous: AuditShape,
  checkedAt: string,
  droppedLines = 0,
): AuditShape {
  const mine = lines.filter((line) => line.group === group);
  if (mine.some((line) => line.kind === "nocurrent")) {
    return { ...previous, reason: AUDIT_SENTENCES.noCurrent };
  }
  const findings: AuditFinding[] = mine
    .filter((line) => line.kind === "finding")
    .map((line) => ({ name: line.name, sizeBytes: line.sizeBytes }))
    .sort((a, b) => b.sizeBytes - a.sizeBytes || (a.name < b.name ? -1 : 1));
  const reason = [
    mine.some((line) => line.kind === "unreadable") ? AUDIT_SENTENCES.partiallyUnreadable : "",
    droppedLines > 0 ? AUDIT_SENTENCES.someUnreadable : "",
  ]
    .filter((part) => part !== "")
    .join("；");
  return { checkedAt, findings, reason };
}

/**
 * 命令成了、输出却整段读不懂：不是空的，一行都没读出（审查 D-02）。空输出是真的没有发现，不算。
 * 这一场合只换 reason、发现和 checkedAt 留着上一轮的——和「真的没有发现」分得开。
 */
export const whollyUnreadable = (stdout: string, lines: readonly AuditLine[]): boolean =>
  lines.length === 0 && stdout.trim() !== "";

/** 空的 audit：从没量成过的样子（规格 DM-44：findings 是空数组、checkedAt 空串、reason 空）。 */
export const EMPTY_AUDIT: AuditShape = { checkedAt: "", findings: [], reason: "" };

/** 本轮里读过的顶层名字，按「工程加提交」缓存：同一轮里同一个提交只读一次。 */
export type NamesCache = Map<string, Promise<string[]>>;

function namesFor(
  ctx: DataMapContext,
  cache: NamesCache,
  binding: BindingShape,
): Promise<string[]> {
  const key = `${binding.projectId}:${binding.deployedCommit}`;
  let reading = cache.get(key);
  if (reading === undefined) {
    reading = readTopLevelNames(
      ctx.deps.git,
      ctx.deps.repoPathOf(binding.projectId),
      binding.deployedCommit,
    );
    cache.set(key, reading);
  }
  return reading;
}

/** 这台服务器上每个落点只换 reason（findings、checkedAt 留着上一轮的）：整台没量成的那几种结局。 */
async function writeReasons(
  ctx: DataMapContext,
  serverId: string,
  bindings: readonly BindingShape[],
  reasonOf: (binding: BindingShape) => string,
): Promise<void> {
  await ctx.deps.db.transaction(async (tx) => {
    const rows = await ctx.deps.repo.locationsOf(
      tx,
      bindings.map((binding) => binding.id),
    );
    await ctx.deps.repo.recordAudited(
      tx,
      bindings.map((binding) => ({
        bindingId: binding.id,
        projectId: binding.projectId,
        serverId,
        deployedCommit: binding.deployedCommit,
        audit: {
          ...(rows.find((row) => row.bindingId === binding.id)?.audit ?? EMPTY_AUDIT),
          reason: reasonOf(binding),
        },
      })),
      ctx.now(),
    );
  });
}

/** 审计一台服务器：一条命令问完，一个事务写每个落点的 audit。被中止（关停中途）什么都不写。 */
export async function auditServer(
  ctx: DataMapContext,
  round: Round,
  serverId: string,
  bindings: readonly BindingShape[],
  cache: NamesCache,
): Promise<void> {
  const facts = await ctx.deps.servers.factsOf(serverId);
  const connection = await ctx.deps.servers.connectionOf(serverId);
  const setup = setupProblem(
    ctx.deps.executor.configured,
    connection,
    facts?.appRoot,
    (bindings[0] as BindingShape).projectId,
  );
  if ("problem" in setup) {
    await writeReasons(
      ctx,
      serverId,
      bindings,
      () => `${AUDIT_SENTENCES.failedPrefix}${setup.problem}`,
    );
    return;
  }
  // 顶层名字读不出只影响这一处：它的 reason 说清单读不出来，发现留着，不进命令。
  const names = await Promise.all(
    bindings.map((binding) =>
      namesFor(ctx, cache, binding).catch((err: unknown) => {
        ctx.deps.log.warn({ err, projectId: binding.projectId }, "读发成那个提交的顶层名字没有成");
        return undefined;
      }),
    ),
  );
  const asked = bindings
    .map((binding, index) => ({ binding, names: names[index] }))
    .filter(
      (entry): entry is { binding: BindingShape; names: string[] } => entry.names !== undefined,
    );
  if (asked.length === 0) {
    await writeReasons(ctx, serverId, bindings, () => AUDIT_SENTENCES.namesUnreadable);
    return;
  }
  const threshold = ctx.deps.tuning.auditThresholdBytes;
  const cap = threshold * AUDIT_CAP_MULTIPLIER;
  const args: string[] = [
    setup.appRoot,
    String(threshold),
    String(cap),
    AUDIT_WHITELIST.join(LIST_SEPARATOR),
    ...asked.flatMap((entry) => [entry.binding.projectId, entry.names.join(LIST_SEPARATOR)]),
  ];
  const timeoutMs = ctx.deps.tuning.auditTimeoutMs;
  let result: CommandResult;
  try {
    result = await ctx.deps.executor.run(
      connection as NonNullable<typeof connection>,
      remoteCommand(AUDIT_SCRIPT, ...args),
      { timeoutMs, signal: round.signal, traceId: round.roundId },
    );
  } catch (err) {
    if (round.signal.aborted) return;
    if (!(err instanceof ExecutorError)) throw err;
    ctx.deps.log.warn(
      loggableError(err, { roundId: round.roundId, serverId }),
      "完整性检查的命令没有跑成",
    );
    const reason = `${AUDIT_SENTENCES.failedPrefix}${problemOf(err, timeoutMs, AUDIT_SENTENCES.commandFailed)}`;
    await writeReasons(ctx, serverId, bindings, () => reason);
    return;
  }
  if (round.signal.aborted) return;
  ctx.record({ roundId: round.roundId }, { serverId }, result, false);
  let dropped = 0;
  const parsed = parseAuditOutput(result.stdout, cap, (line) => {
    dropped += 1;
    ctx.deps.log.warn(
      { roundId: round.roundId, serverId, line },
      "完整性检查的命令回了一行读不懂的结果",
    );
  });
  // 整段读不懂（2026-12-04 审查 D-02）：按「量不出来不是没有发现」只换 reason，发现和 checkedAt 留着上一轮的。
  if (whollyUnreadable(result.stdout, parsed)) {
    await writeReasons(ctx, serverId, bindings, () => AUDIT_SENTENCES.unreadableOutput);
    return;
  }
  const checkedAt = ctx.now().toISOString();
  await ctx.deps.db.transaction(async (tx) => {
    const rows = await ctx.deps.repo.locationsOf(
      tx,
      bindings.map((binding) => binding.id),
    );
    await ctx.deps.repo.recordAudited(
      tx,
      bindings.map((binding) => {
        const askedIndex = asked.findIndex((entry) => entry.binding.id === binding.id);
        const before = rows.find((row) => row.bindingId === binding.id)?.audit ?? EMPTY_AUDIT;
        return {
          bindingId: binding.id,
          projectId: binding.projectId,
          serverId,
          deployedCommit: binding.deployedCommit,
          audit:
            askedIndex < 0
              ? { ...before, reason: AUDIT_SENTENCES.namesUnreadable }
              : auditOf(parsed, askedIndex, before, checkedAt, dropped),
        };
      }),
      ctx.now(),
    );
  });
}
