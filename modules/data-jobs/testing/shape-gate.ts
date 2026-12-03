import type { Tx } from "@nexus/db";
import type { EventRecord } from "@nexus/event-log";
import { createDataJobsContext, type DataJobsDeps, resolveDataJobsDeps } from "../shared.ts";

/**
 * 形状闸的探针（只给集成测试，2026-12-03 审查 D-05）：按应用装模块时的同一段接线
 * （index.ts：createDataJobsContext(resolveDataJobsDeps(…))）在调用者给的事务里发一条事件。
 * 合形状的照常交给事件日志、和事务一起成一起败；不合的在写之前抛。真发事件一律走装模块时建的那个上下文，不经过这里。
 */
export function emitThroughGate(
  deps: DataJobsDeps,
  tx: Tx,
  type: string,
  subject: string,
  payload: unknown,
): Promise<EventRecord> {
  return createDataJobsContext(resolveDataJobsDeps(deps)).emit(
    tx,
    type,
    subject,
    payload,
    undefined,
  );
}
