import { createHash } from "node:crypto";
import { RECEIPT_RECORDED } from "./events.ts";
import type { ReceiptRow } from "./repo.ts";
import { mergeHits, type InspectionHit, type InspectionVerdict } from "./inspection.ts";
import { RECEIPT_PAGE_MAX } from "./schemas.ts";
import { type Caller, type SessionsContext } from "./shared.ts";

/**
 * 完工回执（设计 04「文件怎么分」）：入口、凭据校验、带游标的读（A-60…A-63）。
 * 只做数据面（裁决 5）：入库加带游标的读；收件箱页面、已读位置、分流是第 8 片的。
 * 入口是 public，但验证不靠访问闸：处理函数自己验 Bearer 凭据（A-60）。
 */

export interface ReceiptInput {
  status: "done" | "blocked" | "failed";
  report: string;
  asks?: Array<{ title: string; options: string[]; key: string }> | undefined;
  emits?: Array<{ type: string; object: string; summary: string }> | undefined;
  text?: string | undefined;
  audience?: "user" | "platform" | undefined;
}

export type CreateReceiptResult =
  | { kind: "ok"; receipt: ReceiptRow }
  | { kind: "bad_credential" }
  /** 检查件判了拦截：422，回执不落（A-60 的错误表、A-31 的同一条）。 */
  | { kind: "blocked"; hits: InspectionHit[] };

/** 铸回执凭据要用的散列（与凭据铸造同一把尺：SHA-256 的十六进制串）。 */
function tokenHashOf(authorization: string | undefined): string | undefined {
  if (authorization === undefined) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  const token = match?.[1];
  if (token === undefined || token === "") return undefined;
  return createHash("sha256").update(token).digest("hex");
}

/**
 * 交一份回执（A-60…A-62）：凭据验了才知道是谁的；出方向过一遍检查件；同一个事务里落回执、发事件。
 * 工程和沙盒从凭据的会话推出来，不由请求自报（A-60：自报的键在形状校验就被拒掉）。
 */
export async function createReceipt(
  ctx: SessionsContext,
  input: { authorization: string | undefined; body: ReceiptInput },
  traceId: string | undefined,
): Promise<CreateReceiptResult> {
  const { deps } = ctx;
  const tokenHash = tokenHashOf(input.authorization);
  const sessionId =
    tokenHash === undefined
      ? undefined
      : await deps.repo.findSessionIdByTokenHash(deps.db, tokenHash);
  if (sessionId === undefined) return { kind: "bad_credential" };
  const session = await deps.repo.findSessionById(deps.db, sessionId);
  if (session === undefined) return { kind: "bad_credential" };

  // 出方向的安检（A-30）：逐个文本字段过一遍检查件（report、text、asks 的标题和选项、emits 的摘要）。
  // 命中处换成 [REDACTED:类型]，只有脱敏版落库（A-32 的回执版）；拦截 422，回执不落。
  // 拦截判定把每个字段的 verdict 都并进来（2026-11-29 修订，审查 D-03）：只看 report/text 的话，
  // 第 8 片换模型层检查件后，ask 选项或 emit 摘要里的拦截会被静默放行。
  const hits: InspectionHit[] = [];
  const verdicts: InspectionVerdict[] = [];
  const report = deps.inspect(input.body.report, "out", session.projectId);
  hits.push(...report.hits);
  verdicts.push(report.verdict);
  const freeText =
    input.body.text === undefined
      ? undefined
      : deps.inspect(input.body.text, "out", session.projectId);
  if (freeText !== undefined) {
    hits.push(...freeText.hits);
    verdicts.push(freeText.verdict);
  }
  const asks = (input.body.asks ?? []).map((ask) => {
    const title = deps.inspect(ask.title, "out", session.projectId);
    hits.push(...title.hits);
    verdicts.push(title.verdict);
    const options = ask.options.map((option) => {
      const checked = deps.inspect(option, "out", session.projectId);
      hits.push(...checked.hits);
      verdicts.push(checked.verdict);
      return checked.text;
    });
    return { key: ask.key, title: title.text, options };
  });
  const emits = (input.body.emits ?? []).map((emit) => {
    const summary = deps.inspect(emit.summary, "out", session.projectId);
    hits.push(...summary.hits);
    verdicts.push(summary.verdict);
    return { type: emit.type, object: emit.object, summary: summary.text };
  });
  const allHits = mergeHits(hits);
  if (verdicts.some((verdict) => verdict === "blocked")) {
    return { kind: "blocked", hits: allHits };
  }

  const receipt = await deps.db.transaction(async (tx) => {
    const row = await deps.repo.insertReceipt(tx, {
      sessionId: session.id,
      projectId: session.projectId,
      sandboxId: session.sandboxId,
      audience: input.body.audience ?? "user",
      status: input.body.status,
      report: report.text,
      asks,
      emits,
      text: freeText === undefined ? null : freeText.text,
      at: ctx.now(),
    });
    await ctx.emit(
      tx,
      RECEIPT_RECORDED,
      session.id,
      {
        receiptSeq: row.seq,
        sessionId: session.id,
        projectId: session.projectId,
        sandboxId: session.sandboxId,
        audience: input.body.audience ?? "user",
        status: input.body.status,
        asksCount: asks.length,
        emitsCount: emits.length,
      },
      traceId,
    );
    return row;
  });
  return { kind: "ok", receipt };
}

export interface ReceiptPage {
  receipts: ReceiptRow[];
  nextAfter: number;
  hasMore: boolean;
}

/** 一次读里允许的探测批数上限：可见性过滤可能在库里跳过看不见的工程，给扫描封个顶（实现定下，见模块卡）。 */
const PROBE_BATCH_LIMIT = 25;

/**
 * 一份回执的工程这个人看不看得见：非管理员问工程模块的公开判定（规格 G-32）；管理员不问、一律看得见。
 * 2026-12-04（T-0097，规格 A-83）：工程删掉之后回执还在库里（P-47、RL-59 的勘误：历史比工程活得久），
 * 可工程模块对删掉的工程回谁都看不见——管理员的清单里那一行也要在（行上由页面写「工程已删除」），
 * 所以管理员这一半不再问工程在不在。非管理员照旧逐条问，删掉的工程他的清单里没有。
 * 过滤和 hasMore 的探测两处都只问这一个谓词（原先各写一遍 canSeeProject）。
 */
function receiptVisible(
  deps: Pick<SessionsContext["deps"], "canSeeProject">,
  caller: Caller,
  projectId: string,
): Promise<boolean> {
  return caller.isAdmin ? Promise.resolve(true) : deps.canSeeProject(caller, projectId);
}

/**
 * 读回执（A-63）：只回看得见的工程的（逐条问 receiptVisible，管理员全量——含已删工程的，A-83）；after 游标升序、
 * 每次至多 200 条；nextAfter 是这批最后一条的序号；hasMore 说明后面还有没有看得见的。
 * 旧系统「回最后 200 条、游标按全量算」导致中间永远取不到的形状不进新版。
 */
export async function listReceipts(
  ctx: SessionsContext,
  caller: Caller,
  query: {
    after?: number | undefined;
    audience?: "user" | "platform" | undefined;
    projectId?: string | undefined;
  },
): Promise<ReceiptPage> {
  const { deps } = ctx;
  const filters = {
    ...(query.audience === undefined ? {} : { audience: query.audience }),
    ...(query.projectId === undefined ? {} : { projectId: query.projectId }),
  };
  const after = query.after ?? 0;
  const receipts: ReceiptRow[] = [];
  let cursor = after;
  for (;;) {
    const batch = await deps.repo.receiptsAfter(deps.db, cursor, RECEIPT_PAGE_MAX, filters);
    if (batch.length === 0) break;
    for (const row of batch) {
      cursor = row.seq;
      if (receipts.length >= RECEIPT_PAGE_MAX) break;
      if (!(await receiptVisible(deps, caller, row.projectId))) continue;
      receipts.push(row);
    }
    if (receipts.length >= RECEIPT_PAGE_MAX || batch.length < RECEIPT_PAGE_MAX) break;
  }
  // hasMore：这批之后还有没有看得见的。逐批往下扫，封顶在 PROBE_BATCH_LIMIT——回执量小，够用。
  let hasMore = false;
  if (receipts.length >= RECEIPT_PAGE_MAX) {
    let probes = 0;
    let probeCursor = cursor;
    for (; probes < PROBE_BATCH_LIMIT; probes++) {
      const batch = await deps.repo.receiptsAfter(deps.db, probeCursor, RECEIPT_PAGE_MAX, filters);
      if (batch.length === 0) break;
      probeCursor = batch[batch.length - 1]?.seq ?? probeCursor;
      let visible = false;
      for (const row of batch) {
        if (await receiptVisible(deps, caller, row.projectId)) {
          visible = true;
          break;
        }
      }
      if (visible) {
        hasMore = true;
        break;
      }
      if (batch.length < RECEIPT_PAGE_MAX) break;
    }
  }
  const last = receipts[receipts.length - 1];
  return {
    receipts,
    nextAfter: last === undefined ? after : last.seq,
    hasMore,
  };
}
