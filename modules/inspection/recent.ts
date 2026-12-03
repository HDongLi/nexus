import type { EventLog } from "@nexus/event-log";
import { RECENT_TYPES, toRecentRecords } from "./rules.ts";
import type { InspectionRecordShape } from "./schemas.ts";

/**
 * 最近的记录（规格 IN-17；设计 12「契约」的 InspectionRecord）：事件日志四种事件的投影，不另建表。
 * 读的时候现算：四种各按类型读至多 max 条（都走 events_type_id_idx），合并、按编号新的在前、取 max 条。
 * 每种各读 max 条够用：全局最新的 max 条一定都在各类型自己最新的 max 条之内。
 *
 * 读 `sessions.message.redacted` 是经事件日志的公开读接口拉别的模块的事件（ADR 0006 决定 1 的「订阅对方的事件」，拉取版）：
 * 事件投递还没接（事件日志模块卡「不投递」），这一片不等它；投递接上之后这条读不用改。不读会话模块的表。
 */
export async function readRecent(
  eventLog: Pick<EventLog, "list">,
  max: number,
): Promise<InspectionRecordShape[]> {
  const lists = await Promise.all(RECENT_TYPES.map((type) => eventLog.list({ type, limit: max })));
  return toRecentRecords(
    lists.flat().map((event) => ({
      id: event.id,
      type: event.type,
      payload: event.payload,
      occurredAt: event.occurredAt,
    })),
    max,
  );
}
