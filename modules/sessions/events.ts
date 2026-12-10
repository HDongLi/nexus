import { z } from "zod";

/**
 * 会话模块发出的十四个事件（规格 A-67 的表；助手管理的三个是设计 04b「事件」，2026-12-02 T-0067）。名字全是三段，现有 eventName 放行；source 都是 sessions。
 * payload 的形状全部 strictObject：发出去之前先过形状（shared.ts 的上下文），多一个键当场抛——
 * A-68（事件不带正文、不带路径、不带凭据）靠这道闸保住，不靠自觉。
 *
 * 本卡（T-0028）发其中六个：session.created/started/stopped、message.sent、message.redacted、
 * receipt.recorded；三个 sandbox.* 跟着沙盒走（T-0029），这里一并声明形状，让事件表只有一个出处。
 * session.archived 是第十一个（2026-12-01 T-0065，规格 A-75 到 A-78）：人收的、废弃沙盒时连带收的。
 *
 * 2026-11-29 第 5 片加盖（设计 05「会话模块要加的几样」第 4 条）：七个事件的 actorId 放宽成可省——
 * 队列模块以「平台自己」这个没有账号的调用方调本模块的用例，平台自己做的事没有操作者，事件里就不带这个键
 * （规格裁决 5）。人触发的路径永远带，已有事件的键集合一个字节不变。stopped、message.redacted 本来就可省。
 */

export const SESSION_CREATED = "sessions.session.created" as const;
export const SESSION_STARTED = "sessions.session.started" as const;
export const SESSION_STOPPED = "sessions.session.stopped" as const;
export const SESSION_ARCHIVED = "sessions.session.archived" as const;
export const MESSAGE_SENT = "sessions.message.sent" as const;
export const MESSAGE_REDACTED = "sessions.message.redacted" as const;
export const SANDBOX_CREATED = "sessions.sandbox.created" as const;
export const SANDBOX_MERGED = "sessions.sandbox.merged" as const;
export const SANDBOX_CONFLICTED = "sessions.sandbox.conflicted" as const;
export const SANDBOX_DISCARDED = "sessions.sandbox.discarded" as const;
export const RECEIPT_RECORDED = "sessions.receipt.recorded" as const;

const id = z.string().uuid();

/** 一次安检命中的类型和次数。只有元数据，绝不落命中的原文（规格 A-68）。 */
export const inspectionHits = z
  .array(z.strictObject({ type: z.string().min(1), count: z.number().int().min(1) }))
  .max(32);

const sessionCreatedPayload = z.strictObject({
  sessionId: id,
  projectId: id,
  kind: z.enum(["main", "chat", "sandbox"]),
  name: z.string().max(64),
  /** 人建的是人；平台建的（队列，2026-11-29）没有操作者就不带这个键。 */
  actorId: id.optional(),
});

/**
 * 收起（2026-12-01 T-0065，规格 A-67 的表）：键集合同 created。actorId 是收起的人；废弃沙盒时连带收的，
 * 是点废弃的人——队列以平台自己的身份废弃时没有操作者，就不带这个键（同第 5 片那七个的记法）。
 * 启动对账补记的收起（A-78）不发事件，这里不会有它的形状。
 */
const sessionArchivedPayload = z.strictObject({
  sessionId: id,
  projectId: id,
  kind: z.enum(["main", "chat", "sandbox"]),
  name: z.string().max(64),
  /** 人收的是人；平台废弃沙盒时连带收的没有操作者就不带这个键。 */
  actorId: id.optional(),
});

export const sessionStartedPayload = z.strictObject({
  sessionId: id,
  projectId: id,
  kind: z.enum(["main", "chat", "sandbox"]),
  /**
   * 谁带起的：人点启动是操作者；发消息带起是发消息的人；冲突派单是点合入的人（设计 04「事件」）。
   * 平台自己带起的（队列，2026-11-29）没有操作者就不带这个键。
   */
  actorId: id.optional(),
  /** queue：队列以平台调用方建沙盒、发消息带起的（2026-11-29 第 5 片加盖，规格 Q-17、Q-19）。 */
  cause: z.enum(["person", "message", "sandbox_conflict", "queue"]),
});

/** reason 的五个值同 lastExit.reason（规格 A-01 的表）。 */
export const exitReason = z.enum([
  "person",
  "platform",
  "platform_restart",
  "start_timeout",
  "exited",
]);

/**
 * stopped 的 payload 里 actorId 是可选的：由人的请求带起的才带（人停的、合入收回、废弃），
 * 进程自己退出的不带（规格 A-67 的表）。strictObject 的 optional 键不出现在对象上就不过形状这道关。
 */
export const sessionStoppedPayload = z.strictObject({
  sessionId: id,
  projectId: id,
  reason: exitReason,
  exitCode: z.number().int().nullable(),
  actorId: id.optional(),
});

export const messageSentPayload = z.strictObject({
  sessionId: id,
  seq: z.number().int().min(1),
  /** 人发的是人；平台发的（队列，2026-11-29）没有替谁就缺键。 */
  actorId: id.optional(),
  attachmentCount: z.number().int().min(0),
  redacted: z.boolean(),
});

export const messageRedactedPayload = z.strictObject({
  sessionId: id,
  projectId: id,
  direction: z.enum(["in", "out"]),
  hits: inspectionHits,
  /** 交回执的是代理，不带操作者（规格 A-67 的表）。 */
  actorId: id.optional(),
});

const sandboxCreatedPayload = z.strictObject({
  sandboxId: id,
  projectId: id,
  task: z.string().min(1).max(40),
  branch: z.string().min(1),
  baseCommit: z.string().min(1),
  /** 平台建的沙盒没有操作者，不带这个键（Q-19）。 */
  actorId: id.optional(),
  /** 关联的同工程讨论会话（2026-12-10 T-0113 §4，仅非空时携带）。 */
  sourceSessionId: id.optional(),
});

const sandboxMergedPayload = z.strictObject({
  sandboxId: id,
  projectId: id,
  task: z.string().min(1).max(40),
  mergeCommit: z.string().min(1),
  commits: z.number().int().min(0),
  /** 平台合的（队列）没有操作者，不带这个键。 */
  actorId: id.optional(),
});

const sandboxConflictedPayload = z.strictObject({
  sandboxId: id,
  projectId: id,
  task: z.string().min(1).max(40),
  commits: z.number().int().min(0),
  actorId: id.optional(),
  resolveDispatched: z.boolean(),
});

const sandboxDiscardedPayload = z.strictObject({
  sandboxId: id,
  projectId: id,
  task: z.string().min(1).max(40),
  unmergedCommits: z.number().int().min(0),
  forced: z.boolean(),
  /** 平台废弃的（队列收场）没有操作者，不带这个键。 */
  actorId: id.optional(),
});

const receiptRecordedPayload = z.strictObject({
  receiptSeq: z.number().int().min(1),
  sessionId: id,
  projectId: id,
  sandboxId: id.nullable(),
  audience: z.enum(["user", "platform"]),
  status: z.enum(["done", "blocked", "failed"]),
  asksCount: z.number().int().min(0),
  emitsCount: z.number().int().min(0),
});

/**
 * 助手管理的三个事件（2026-12-02 T-0067，设计 04b「事件」）。subject 和 payload 里的 assistantId 都是助手的短名，
 * 不是 UUID（表的主键就是短名）。管理路由是 admin 级，操作者一定有：actorId 必有，不可省——同服务器的三个事件。
 * 种子灌进去的不发（没有操作者，启动时也没有请求号）。「试一下」不发：它什么都不改。
 */
export const ASSISTANT_CREATED = "sessions.assistant.created" as const;
export const ASSISTANT_UPDATED = "sessions.assistant.updated" as const;
export const ASSISTANT_DELETED = "sessions.assistant.deleted" as const;

/** 助手的短名（表的主键；同任务名的式子，这里只钉非空与非空白）。 */
const shortName = z.string().min(1).max(40);

export const assistantCreatedPayload = z.strictObject({
  assistantId: shortName,
  name: z.string().max(64),
  adapter: z.enum(["ndjson", "claude-code", "openhands"]),
  actorId: id,
});

export const assistantDeletedPayload = z.strictObject({
  assistantId: shortName,
  name: z.string().max(64),
  actorId: id,
});

/**
 * changes 只列真变了的键，至少一处（形状上保证）。name、isDefault 记前后值；其余九样只记「变了」——
 * 命令、MCP 配置里可能带路径，环境变量里可能带值（A-68；同 06a 对连接档案的做法；2026-12-10 T-0113 §5.1 增 skills/mcpServers）。
 */
export const assistantUpdatedPayload = z.strictObject({
  assistantId: shortName,
  actorId: id,
  changes: z
    .strictObject({
      name: z.strictObject({ from: z.string().max(64), to: z.string().max(64) }).optional(),
      isDefault: z.strictObject({ from: z.boolean(), to: z.boolean() }).optional(),
      adapter: z.strictObject({ changed: z.literal(true) }).optional(),
      command: z.strictObject({ changed: z.literal(true) }).optional(),
      env: z.strictObject({ changed: z.literal(true) }).optional(),
      envNames: z.strictObject({ changed: z.literal(true) }).optional(),
      model: z.strictObject({ changed: z.literal(true) }).optional(),
      effort: z.strictObject({ changed: z.literal(true) }).optional(),
      resume: z.strictObject({ changed: z.literal(true) }).optional(),
      skills: z.strictObject({ changed: z.literal(true) }).optional(),
      mcpServers: z.strictObject({ changed: z.literal(true) }).optional(),
    })
    .refine(
      (changes) =>
        changes.name !== undefined ||
        changes.isDefault !== undefined ||
        changes.adapter !== undefined ||
        changes.command !== undefined ||
        changes.env !== undefined ||
        changes.envNames !== undefined ||
        changes.model !== undefined ||
        changes.effort !== undefined ||
        changes.resume !== undefined ||
        changes.skills !== undefined ||
        changes.mcpServers !== undefined,
      { message: "changes 至少一处" },
    ),
});

export type AssistantUpdatedChanges = z.output<typeof assistantUpdatedPayload>["changes"];

/** 事件类型到 payload 形状的登记。shared.ts 的 emit 按它查，多一个键当场抛。 */
export const payloadSchemas: Record<string, z.ZodType> = {
  [SESSION_CREATED]: sessionCreatedPayload,
  [SESSION_STARTED]: sessionStartedPayload,
  [SESSION_STOPPED]: sessionStoppedPayload,
  [SESSION_ARCHIVED]: sessionArchivedPayload,
  [MESSAGE_SENT]: messageSentPayload,
  [MESSAGE_REDACTED]: messageRedactedPayload,
  [SANDBOX_CREATED]: sandboxCreatedPayload,
  [SANDBOX_MERGED]: sandboxMergedPayload,
  [SANDBOX_CONFLICTED]: sandboxConflictedPayload,
  [SANDBOX_DISCARDED]: sandboxDiscardedPayload,
  [RECEIPT_RECORDED]: receiptRecordedPayload,
  [ASSISTANT_CREATED]: assistantCreatedPayload,
  [ASSISTANT_UPDATED]: assistantUpdatedPayload,
  [ASSISTANT_DELETED]: assistantDeletedPayload,
};

export type SessionCreatedPayload = z.output<typeof sessionCreatedPayload>;
export type SessionStartedPayload = z.output<typeof sessionStartedPayload>;
export type SessionStoppedPayload = z.output<typeof sessionStoppedPayload>;
export type SessionArchivedPayload = z.output<typeof sessionArchivedPayload>;
export type MessageSentPayload = z.output<typeof messageSentPayload>;
export type MessageRedactedPayload = z.output<typeof messageRedactedPayload>;
export type SandboxCreatedPayload = z.output<typeof sandboxCreatedPayload>;
export type SandboxMergedPayload = z.output<typeof sandboxMergedPayload>;
export type SandboxConflictedPayload = z.output<typeof sandboxConflictedPayload>;
export type SandboxDiscardedPayload = z.output<typeof sandboxDiscardedPayload>;
export type ReceiptRecordedPayload = z.output<typeof receiptRecordedPayload>;
