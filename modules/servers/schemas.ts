import { z } from "zod";
import {
  APP_ROOT_RULE,
  AVATAR_RULE,
  BASE_URL_RULE,
  CONNECTION_HOST_RULE,
  CONNECTION_PORT_RULE,
  CONNECTION_USER_PATTERN,
  CONNECTION_USER_RULE,
  NAME_RULE,
  NOTE_RULE,
  PORT_MAX,
  PORT_MIN,
  appRootAccepted,
  avatarAccepted,
  baseUrlAccepted,
  connectionHostAccepted,
  noteAccepted,
  nameAccepted,
} from "./rules.ts";

/**
 * 服务器模块的契约形状（设计 06a「契约」，规格 RL-01、RL-02、RL-13）。
 * 路由声明、契约测试、用例校验三方共用同一套式子和上限（都在 rules.ts），不抄第二遍。
 * 请求体、回应全是严格对象：多一个键 400——连接档案里带口令、钥匙、钥匙文件的位置一律不收（规格 RL-02）。
 */

const uuid = z.string().uuid();
const datetime = z.iso.datetime();
/** 没有是空串的时间（规格「路由与总则」的记法）。 */
const datetimeOrEmpty = z.union([datetime, z.literal("")]);

/** ok 通、unreachable 连不上、unknown 没探过或没配连接档案。 */
export const reachabilitySchema = z.enum(["ok", "unreachable", "unknown"]);
export type Reachability = z.output<typeof reachabilitySchema>;

/** Server 恰好十个键（2026-11-30 勘误后）。没有入口地址、头像字、备注、验活时刻都是空串，不是 null。 */
export const serverSchema = z.strictObject({
  id: uuid,
  name: z.string().min(1),
  baseUrl: z.string(),
  avatar: z.string(),
  note: z.string(),
  reachability: reachabilitySchema,
  reachabilityCheckedAt: datetimeOrEmpty,
  lastReachableAt: datetimeOrEmpty,
  createdAt: datetime,
  updatedAt: datetime,
});

/** 连接档案恰好三样，不带任何秘密（规格 RL-13）。式子写进契约，读契约的人一眼看得到。 */
export const connectionSchema = z.strictObject({
  user: z
    .string()
    .regex(CONNECTION_USER_PATTERN, CONNECTION_USER_RULE)
    .describe(CONNECTION_USER_RULE),
  host: z
    .string()
    .describe(CONNECTION_HOST_RULE)
    .refine(connectionHostAccepted, { message: CONNECTION_HOST_RULE }),
  port: z.number().int().min(PORT_MIN).max(PORT_MAX).describe(CONNECTION_PORT_RULE),
});

/** ServerSettings 恰好两个键（规格「路由与总则」）：只有管理员看得到、改得了。 */
export const serverSettingsSchema = z.strictObject({
  connection: connectionSchema.nullable(),
  appRoot: z.string().describe(APP_ROOT_RULE).refine(appRootAccepted, { message: APP_ROOT_RULE }),
});

const name = z.string().describe(NAME_RULE).refine(nameAccepted, { message: NAME_RULE });
const baseUrl = z
  .string()
  .describe(BASE_URL_RULE)
  .refine(baseUrlAccepted, { message: BASE_URL_RULE });
const avatar = z.string().describe(AVATAR_RULE).refine(avatarAccepted, { message: AVATAR_RULE });
const note = z.string().describe(NOTE_RULE).refine(noteAccepted, { message: NOTE_RULE });

export const createServerRequest = z.strictObject({
  name,
  baseUrl: baseUrl.optional(),
  avatar: avatar.optional(),
  note: note.optional(),
});

/** 四样里至少带一个；带了别的键一律 400（规格 RL-17、RL-02）。 */
export const updateServerRequest = z
  .strictObject({
    name: name.optional(),
    baseUrl: baseUrl.optional(),
    avatar: avatar.optional(),
    note: note.optional(),
  })
  .refine(
    (body) =>
      body.name !== undefined ||
      body.baseUrl !== undefined ||
      body.avatar !== undefined ||
      body.note !== undefined,
    { message: "名字、入口地址、头像字、备注至少带一个" },
  );

/** 整体替换：两个键都必须带。清掉档案给 connection: null，清掉应用根目录给 appRoot: ""（规格 RL-17）。 */
export const setServerSettingsRequest = serverSettingsSchema;

/** 验证连接的成功体是二选一的严格对象：ok 真时恰有 latencyMs，假时恰有 reason（设计 06a「契约」）。 */
export const verifyResultSchema = z.union([
  z.strictObject({ ok: z.literal(true), latencyMs: z.number().int().min(0) }),
  z.strictObject({ ok: z.literal(false), reason: z.string().min(1) }),
]);

export const serverListSchema = z.strictObject({ servers: z.array(serverSchema) });
export const singleServerSchema = z.strictObject({ server: serverSchema });
export const singleSettingsSchema = z.strictObject({ settings: serverSettingsSchema });
export const okSchema = z.strictObject({ ok: z.literal(true) });

/** 编号的数组，没有重复；重复的编号算形状不合（同工程模块的 G-02）。 */
export const serverIdsSchema = z.strictObject({
  serverIds: z.array(uuid).refine((ids) => new Set(ids).size === ids.length, "服务器编号有重复"),
});

/** 路径参数都是编号，不是名字（规格「路由与总则」）。 */
export const serverParams = z.strictObject({ serverId: uuid });
export const groupParams = z.strictObject({ groupId: uuid });
