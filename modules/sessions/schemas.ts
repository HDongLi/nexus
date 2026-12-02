import { z } from "zod";

/**
 * 会话模块的契约形状与规则（设计 04「契约」「配置」）。这个文件只依赖 zod：路由声明、契约测试、
 * 用例校验三方共用同一套式子和上限，不抄第二遍（工程模块 slug/names 的做法）。
 */

/** 任务名的规则（规格 A-11）：聊天位和沙盒共用这一个名字空间，按原样保存。 */
export const TASK_NAME_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;
export const TASK_NAME_RULE = "名字是 1 到 40 个字母、数字、短横线或下划线";

/** 一段文本的码点数（长度都按码点数，一个四字节字符算一个，规格「术语」）。 */
export function codepoints(text: string): number {
  return [...text].length;
}

/** 消息正文 1 到 20000 个码点（A-29，初值）。 */
export const MESSAGE_MAX_CODEPOINTS = 20_000;
/** 单条条目文本 32000 个码点，超过截断并打标记（A-35，初值）。 */
export const ENTRY_MAX_CODEPOINTS = 32_000;
/** 回执的形状上限（A-61）。 */
export const RECEIPT_REPORT_MAX_CODEPOINTS = 200;
export const RECEIPT_TEXT_MAX_CODEPOINTS = 4000;
/** 读轨迹：limit 缺省 100、最大 500（A-36）。 */
export const TRANSCRIPT_LIMIT_DEFAULT = 100;
export const TRANSCRIPT_LIMIT_MAX = 500;
/** 读回执：每次至多 200 条（A-63）。 */
export const RECEIPT_PAGE_MAX = 200;

const uuid = z.string().uuid();
const datetime = z.iso.datetime();
/** 没有是空串的时间（规格「路由与总则」的记法，同发布、服务器两个模块）。 */
const datetimeOrEmpty = z.union([datetime, z.literal("")]);

export const sessionKindSchema = z.enum(["main", "chat", "sandbox"]);
export const sessionStatusSchema = z.enum(["stopped", "starting", "running"]);
export const entryKindSchema = z.enum([
  "user",
  "assistant",
  "thinking",
  "tool_call",
  "tool_result",
  "system",
]);
export const exitReasonSchema = z.enum([
  "person",
  "platform",
  "platform_restart",
  "start_timeout",
  "exited",
]);

/** Session 恰好十四个键（规格「路由与总则」；archivedAt 是 2026-12-01 加的第十四个键，T-0065）。 */
export const sessionSchema = z.strictObject({
  id: uuid,
  projectId: uuid,
  kind: sessionKindSchema,
  /** 主会话是空串（A-01 的表）。 */
  name: z.string(),
  /** 助手编号；还没选定过助手时是空串。 */
  assistant: z.string(),
  /** 只有沙盒会话有值，其余是空串（A-01 的表）。 */
  sandboxId: z.string(),
  status: sessionStatusSchema,
  working: z.boolean(),
  createdById: uuid.nullable(),
  createdAt: datetime,
  lastActivityAt: datetime,
  lastSeq: z.number().int().min(0),
  lastExit: z
    .strictObject({
      at: datetime,
      code: z.number().int().nullable(),
      reason: exitReasonSchema,
    })
    .nullable(),
  /** 收起的时刻（规格 A-75）；没收起是空串。 */
  archivedAt: datetimeOrEmpty,
});

/** 条目上记的附件元数据：恰好三个键，没有路径（A-42）。 */
export const attachmentRefSchema = z.strictObject({
  id: uuid,
  name: z.string(),
  size: z.number().int().min(0),
});

/** Entry 恰好九个键（规格「路由与总则」）。 */
export const entrySchema = z.strictObject({
  seq: z.number().int().min(1),
  kind: entryKindSchema,
  text: z.string(),
  tool: z.string(),
  callId: z.string(),
  senderId: uuid.nullable(),
  attachments: z.array(attachmentRefSchema),
  at: datetime,
  truncated: z.boolean(),
});

/** Attachment 恰好四个键，没有路径（A-39 的契约测试盯它）。 */
export const attachmentSchema = z.strictObject({
  id: uuid,
  name: z.string(),
  size: z.number().int().min(0),
  kind: z.enum(["image", "file"]),
});

/** Inspection 两个键（规格「路由与总则」）。拦截时不回 201，所以 verdict 只出现 passed 和 redacted。 */
export const inspectionSchema = z.strictObject({
  verdict: z.enum(["passed", "redacted"]),
  hits: z.array(z.strictObject({ type: z.string().min(1), count: z.number().int().min(1) })),
});

/** Assistant 一律三个键（A-07）。 */
export const assistantSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  available: z.boolean(),
});

// ---- 助手管理（设计 04b「契约」，2026-12-02 T-0067）----

/** 适配器的两种；规则表在 assistant-rules.ts，这里只放形状给契约（铁律 5：路由声明不依赖用例文件）。 */
export const assistantAdapterSchema = z.enum(["ndjson", "claude-code"]);

/** 环境变量的名字：^[A-Z_][A-Z0-9_]*$，不以 NEXUS_ 开头（平台给的三样不许盖）。 */
const ENV_NAME_RULE = /^[A-Z_][A-Z0-9_]*$/;
const envName = z
  .string()
  .regex(ENV_NAME_RULE, "环境变量的名字要像大写标识符")
  .refine((name) => !name.startsWith("NEXUS_"), "环境变量的名字不许以 NEXUS_ 开头");

/**
 * 控制字符：U+0000 到 U+001F 和 U+007F（设计 04b「规则」）：助手的每个字符串字段都不许含——命令的参数要经 cmd.exe
 * 走，换行会截断（实测记录 L）。规则表（assistant-rules.ts）从这里拿，不抄第二遍。
 */
// eslint-disable-next-line no-control-regex -- 这里就是要匹配控制字符（设计 04b「规则」）
export const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const singleLine = (rule: string) => z.string().refine((text) => !CONTROL_CHARS.test(text), rule);

/**
 * AssistantConfig 恰好十三个键（管理员；设计 04b「形状」）。available 此刻算（可执行文件在不在 PATH 上），不存库；
 * model、effort 留空是空串。生成的契约包是唯一出处：契约测试按这十三个键盯。
 */
export const assistantConfigSchema = z.strictObject({
  id: z.string().regex(TASK_NAME_PATTERN, TASK_NAME_RULE),
  name: z.string().min(1),
  adapter: assistantAdapterSchema,
  command: z.array(singleLine("命令的每个参数是单行、没有控制字符")).min(1),
  env: z.record(z.string(), z.string()),
  envNames: z.array(z.string()),
  /** 空串是留空（用它的缺省）；只对 claude-code 有意义。 */
  model: z.string(),
  effort: z.string(),
  resume: z.boolean(),
  isDefault: z.boolean(),
  available: z.boolean(),
  createdAt: datetime,
  updatedAt: datetime,
});

/** 新建：编号可省（省了平台铸一个）；其余都可省，缺省见规则表。多一个键 400。 */
export const createAssistantRequest = z.strictObject({
  id: z.string().regex(TASK_NAME_PATTERN, TASK_NAME_RULE).optional(),
  name: z.string().optional(),
  adapter: assistantAdapterSchema.optional(),
  command: z.array(singleLine("命令的每个参数是单行、没有控制字符")).optional(),
  env: z.record(envName, singleLine("环境变量的值不许含控制字符")).optional(),
  envNames: z.array(envName).optional(),
  model: singleLine("模型不含控制字符").optional(),
  effort: z.string().optional(),
  resume: z.boolean().optional(),
  isDefault: z.boolean().optional(),
});

/** 改：上面那些可改的键，至少带一个；没带的保持原值。逐字段的规则在用例里对合并后的整体判（规则表）。 */
export const updateAssistantRequest = z
  .strictObject({
    name: z.string().optional(),
    adapter: assistantAdapterSchema.optional(),
    command: z.array(singleLine("命令的每个参数是单行、没有控制字符")).optional(),
    env: z.record(envName, singleLine("环境变量的值不许含控制字符")).optional(),
    envNames: z.array(envName).optional(),
    model: singleLine("模型不含控制字符").optional(),
    effort: z.string().optional(),
    resume: z.boolean().optional(),
    isDefault: z.boolean().optional(),
  })
  .refine((body) => Object.values(body).some((value) => value !== undefined), {
    message: "至少带一个要改的键",
  });

/** 路径里的 assistantId 是短名，不是 UUID（设计 04b「表」：编号为什么不是 UUID）。 */
export const assistantIdParam = z.strictObject({ assistantId: z.string().min(1) });

/** 试一下：200 加 ok。通带用了多少毫秒和回话；不通带一句人话（不走错误码，同验证服务器）。 */
export const probeResultSchema = z.union([
  z.strictObject({ ok: z.literal(true), latencyMs: z.number().int().min(0), reply: z.string() }),
  z.strictObject({ ok: z.literal(false), reason: z.string().min(1) }),
]);

/** 管理员的清单：按创建时间升序。 */
export const assistantConfigListSchema = z.strictObject({
  assistants: z.array(assistantConfigSchema),
});

/** 沙盒的九个状态（A-48 的次序判出来的，设计 04「沙盒与合入」）。 */
export const sandboxStateSchema = z.enum([
  "idle",
  "dirty",
  "ready",
  "conflict",
  "resolved",
  "merged",
  "missing",
  "unknown",
  "discarded",
]);
export type SandboxState = z.output<typeof sandboxStateSchema>;

/** Sandbox 恰好十五个键（规格「路由与总则」）。ahead、behind 算不出来是空；还没的时间也是空。 */
export const sandboxSchema = z.strictObject({
  id: uuid,
  projectId: uuid,
  task: z.string().min(1),
  branch: z.string().min(1),
  sessionId: uuid,
  state: sandboxStateSchema,
  ahead: z.number().int().min(0).nullable(),
  behind: z.number().int().min(0).nullable(),
  dirty: z.boolean(),
  baseCommit: z.string().min(1),
  mergeCommit: z.string().min(1).nullable(),
  createdById: uuid.nullable(),
  createdAt: datetime,
  mergedAt: datetime.nullable(),
  lastConflictAt: datetime.nullable(),
});

/** ProjectState 五个键（A-08）。主会话还没建出来的时候 session 是空。 */
export const projectStateSchema = z.strictObject({
  projectId: uuid,
  session: sessionSchema.nullable(),
  activeSandboxes: z.number().int().min(0),
  conflictSandboxes: z.number().int().min(0),
  runningChats: z.number().int().min(0),
});

/** 回执里要人裁决的事：标题、不少于两个选项、键（A-61）。 */
export const receiptAskSchema = z.strictObject({
  title: z.string().min(1),
  options: z.array(z.string().min(1)).min(2),
  key: z.string().min(1),
});

/** 回执里派生的事：类型、对象、一句话摘要（A-61）。 */
export const receiptEmitSchema = z.strictObject({
  type: z.string().min(1),
  object: z.string().min(1),
  summary: z.string().min(1),
});

/** Receipt 十一个键（A-61）。 */
export const receiptSchema = z.strictObject({
  seq: z.number().int().min(1),
  sessionId: uuid,
  projectId: uuid,
  sandboxId: uuid.nullable(),
  audience: z.enum(["user", "platform"]),
  status: z.enum(["done", "blocked", "failed"]),
  report: z.string(),
  asks: z.array(receiptAskSchema),
  emits: z.array(receiptEmitSchema),
  text: z.string().nullable(),
  at: datetime,
});

// ---- 请求体 ----

/**
 * 建会话：能选的只有助手编号（A-02）。kind 是 main 或 chat；聊天位必须有名字且合任务名的规则（A-11）。
 * strictObject：多一个键（cwd、args、env……）一律 400。
 */
export const createSessionRequest = z
  .strictObject({
    kind: z.enum(["main", "chat"]),
    name: z.string().regex(TASK_NAME_PATTERN, TASK_NAME_RULE).optional(),
    assistant: z.string().min(1).optional(),
  })
  .refine((body) => body.kind !== "chat" || (body.name !== undefined && body.name !== ""), {
    message: "聊天位要有名字",
  });

/** 启动：能选的只有助手编号和要不要重置（A-02）。 */
export const startSessionRequest = z.strictObject({
  assistant: z.string().min(1).optional(),
  reset: z.boolean().optional(),
});

/** 发消息：正文 1 到 20000 个码点（A-29），附件是编号的数组（A-42）。 */
export const sendMessageRequest = z.strictObject({
  text: z
    .string()
    .refine((text) => codepoints(text) >= 1, "正文不能是空的")
    .refine(
      (text) => codepoints(text) <= MESSAGE_MAX_CODEPOINTS,
      `正文最多 ${String(MESSAGE_MAX_CODEPOINTS)} 个码点`,
    ),
  attachments: z.array(uuid).optional(),
});

/** 读轨迹的查询串（A-36）。after 和 before 只给一个；limit 到 500 为止。 */
export const transcriptQuery = z
  .object({
    after: z.coerce.number().int().min(0).optional(),
    before: z.coerce.number().int().min(0).optional(),
    limit: z.coerce.number().int().min(1).max(TRANSCRIPT_LIMIT_MAX).optional(),
  })
  .refine((query) => !(query.after !== undefined && query.before !== undefined), {
    message: "after 和 before 只给一个",
  });

/** SSE 流的查询串：收过的最后序号（设计 04「契约」第十八条）。 */
export const streamQuery = z.object({ after: z.coerce.number().int().min(0).optional() });

/** 读回执的查询串（A-63）。 */
export const receiptsQuery = z.object({
  after: z.coerce.number().int().min(0).optional(),
  audience: z.enum(["user", "platform"]).optional(),
  projectId: uuid.optional(),
});

/**
 * 交回执的请求体：恰好这六个键（A-61），多一个（sessionId、projectId、from……）都是形状不合。
 * report 1 到 200 个码点；text 至多 4000；asks 每项至少两个选项；emits 每项要有 summary。
 */
export const createReceiptRequest = z.strictObject({
  status: z.enum(["done", "blocked", "failed"]),
  report: z
    .string()
    .refine(
      (text) => codepoints(text) >= 1 && codepoints(text) <= RECEIPT_REPORT_MAX_CODEPOINTS,
      `report 要在 1 到 ${String(RECEIPT_REPORT_MAX_CODEPOINTS)} 个码点之间`,
    ),
  asks: z.array(receiptAskSchema).optional(),
  emits: z.array(receiptEmitSchema).optional(),
  text: z
    .string()
    .refine(
      (text) => codepoints(text) <= RECEIPT_TEXT_MAX_CODEPOINTS,
      `text 至多 ${String(RECEIPT_TEXT_MAX_CODEPOINTS)} 个码点`,
    )
    .optional(),
  audience: z.enum(["user", "platform"]).optional(),
});

/** 路径参数都是编号，不是短名、任务名（A-01）。 */
export const projectIdParam = z.strictObject({ projectId: uuid });
export const sessionIdParam = z.strictObject({ projectId: uuid, sessionId: uuid });
export const sandboxIdParam = z.strictObject({ projectId: uuid, sandboxId: uuid });

/**
 * 建沙盒：任务名合任务名的规则（A-11），能选的只有助手编号（A-02；同建会话）。
 * strictObject：多一个键（cwd、args、env……）一律 400。
 */
export const createSandboxRequest = z.strictObject({
  task: z.string().regex(TASK_NAME_PATTERN, TASK_NAME_RULE),
  assistant: z.string().min(1).optional(),
});

/** 废弃（A-58）：有未合入提交或未提交改动时必须带 force。 */
export const discardSandboxRequest = z.strictObject({
  force: z.boolean().optional(),
});
