import { z } from "zod";

/**
 * 服务器模块发出的六个事件（规格的事件表，2026-11-30 第 6 片）。名字全是三段，现有 eventName 放行；
 * source 都是 servers。subject 一律是服务器编号，`servers.visibility.changed` 的是组编号。
 * payload 全是 strictObject：发出去之前先过形状（shared.ts 的上下文），多一个键当场抛——
 * RL-61（不带连接档案的值、应用根目录、钥匙、命令的原始输出）靠这道闸保住。
 *
 * 由人触发的带 actorId 和该请求的 traceId；验活定时器发的两样都不带；
 * 验证连接顺带造成的翻转带 traceId、不带 actorId（规格的事件表里这两件只有 serverId）。
 */

/** 登记成功。 */
export const SERVER_CREATED = "servers.server.created" as const;
/** 名字、入口地址、头像字、备注、连接档案、应用根目录真的变了。没变的请求不发（规格 RL-17）。 */
export const SERVER_UPDATED = "servers.server.updated" as const;
/** 删除。删服务器时认领关系随约束删掉，不发 visibility.changed（规格 RL-63）。 */
export const SERVER_DELETED = "servers.server.deleted" as const;
/** 验活从通变成连不上（规格 RL-60）。 */
export const SERVER_UNREACHABLE = "servers.server.unreachable" as const;
/** 验活从连不上变成通。 */
export const SERVER_REACHABLE = "servers.server.reachable" as const;
/** 一个组看得见的服务器真的变了：管理员整体替换（规格 RL-16）。 */
export const VISIBILITY_CHANGED = "servers.visibility.changed" as const;

const id = z.string().uuid();

/** 一处改动的前后两个值。 */
const change = z.strictObject({ from: z.string(), to: z.string() });

export const serverCreatedPayload = z.strictObject({ serverId: id, name: z.string(), actorId: id });
export const serverDeletedPayload = z.strictObject({ serverId: id, name: z.string(), actorId: id });

/** 验活、验证连接造成的翻转：只有服务器编号。 */
export const serverReachabilityPayload = z.strictObject({ serverId: id });

/**
 * changes 只列真变了的键，至少一处（形状上保证）。连接档案和应用根目录只记键名和「变了」，不记值：
 * 规格「事件」一节和 RL-61——带值的 { from, to } 会把档案和应用根目录泄进事件。
 */
export const serverUpdatedPayload = z.strictObject({
  serverId: id,
  actorId: id,
  changes: z
    .strictObject({
      name: change.optional(),
      baseUrl: change.optional(),
      avatar: change.optional(),
      note: change.optional(),
      connection: z.strictObject({ changed: z.literal(true) }).optional(),
      appRoot: z.strictObject({ changed: z.literal(true) }).optional(),
    })
    .refine(
      (changes) =>
        changes.name !== undefined ||
        changes.baseUrl !== undefined ||
        changes.avatar !== undefined ||
        changes.note !== undefined ||
        changes.connection !== undefined ||
        changes.appRoot !== undefined,
      "changes 里至少要有一处改动",
    ),
});

/** 可见服务器的 from、to 是编号的数组，按原样全量记，不记差集（规格「事件」一节）。 */
export const visibilityChangedPayload = z.strictObject({
  groupId: id,
  actorId: id,
  changes: z.strictObject({ serverIds: z.strictObject({ from: z.array(id), to: z.array(id) }) }),
});

/** 事件类型到 payload 形状的登记。shared.ts 的 emit 按它查，多一个键当场抛。 */
export const payloadSchemas: Record<string, z.ZodType> = {
  [SERVER_CREATED]: serverCreatedPayload,
  [SERVER_UPDATED]: serverUpdatedPayload,
  [SERVER_DELETED]: serverDeletedPayload,
  [SERVER_UNREACHABLE]: serverReachabilityPayload,
  [SERVER_REACHABLE]: serverReachabilityPayload,
  [VISIBILITY_CHANGED]: visibilityChangedPayload,
};

export type ServerUpdatedChanges = {
  name?: { from: string; to: string };
  baseUrl?: { from: string; to: string };
  avatar?: { from: string; to: string };
  note?: { from: string; to: string };
  connection?: { changed: true };
  appRoot?: { changed: true };
};
export type VisibilityChangedChanges = { serverIds: { from: string[]; to: string[] } };
export type ServerCreatedPayload = z.output<typeof serverCreatedPayload>;
export type ServerUpdatedPayload = z.output<typeof serverUpdatedPayload>;
export type ServerDeletedPayload = z.output<typeof serverDeletedPayload>;
export type ServerReachabilityPayload = z.output<typeof serverReachabilityPayload>;
export type VisibilityChangedPayload = z.output<typeof visibilityChangedPayload>;
