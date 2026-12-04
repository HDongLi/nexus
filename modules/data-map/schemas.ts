import { z } from "zod";

/**
 * 数据地图的契约形状（设计 13「契约」；规格数据地图「几样形状」，2026-12-04 T-0097）。路由声明、契约测试、
 * 用例、落库的 JSON 四方共用同一套式子，不抄第二遍。回应全是严格对象：键不多不少（规格 DM-60 的形状表）。
 * 时间的记法照规格：没有的值一律是空串，时间也是；字节数是整数（到 2^53 都放得下）或 null。
 */

const uuid = z.string().uuid();
const datetime = z.iso.datetime();
/** 没有是空串的时间（规格「路由与总则」的记法）。 */
const datetimeOrEmpty = z.union([datetime, z.literal("")]);
const uuidOrEmpty = z.union([uuid, z.literal("")]);
/** 提交号：git 的四十位十六进制；没有就是空串。 */
const commit = z.string().regex(/^[0-9a-f]{40}$/);
const commitOrEmpty = z.union([z.literal(""), commit]);
const bytes = z.number().int().min(0);

/** 上限的缺省值（规格「未确定」的几个初值；单元测试钉住）：声明路径至多 512 个字符、note 至多 200 个码点。 */
export const LIMITS = { pathMax: 512, noteMax: 200, topNamesMax: 2000 } as const;

/**
 * 相对数据根目录的路径（规格 DM-11 的形状）：用斜杠分隔、不以斜杠开头，每一段都不是空串、`.`、`..`，
 * 不含空白和控制字符，至多 512 个字符。不合格就是整份声明不合形（invalid）。
 * 这一条规则也保证了路径落在数据根目录之内——平台上不再有「越界检查」（规格 DM-14）。
 */
const PATH_RULE =
  "相对数据根目录的路径：不以 / 开头，不含 . 或 .. 段，不含空白和控制字符，至多 512 个字符";
export const relativePath = z
  .string()
  .min(1)
  .max(LIMITS.pathMax)
  .refine((value: string) => {
    if (/\s|\p{Cc}|\u{2028}|\u{2029}/u.test(value)) return false;
    return value
      .split("/")
      .every((segment) => segment !== "" && segment !== "." && segment !== "..");
  }, PATH_RULE);

/** DataPath 恰好三个键。 */
export const dataPathSchema = z.strictObject({
  path: relativePath,
  kind: z.enum(["file", "dir"]),
  note: z.string().max(LIMITS.noteMax),
});
export type DataPath = z.output<typeof dataPathSchema>;

/** 声明的五种来路（规格 DM-13）。 */
export const declarationSourceSchema = z.enum([
  "deployed",
  "missing",
  "invalid",
  "unreadable",
  "not_deployed",
]);
export type DeclarationSource = z.output<typeof declarationSourceSchema>;

/** Declaration 恰好四个键；source 不是 deployed 时 paths 是空数组。 */
export const declarationSchema = z.strictObject({
  source: declarationSourceSchema,
  commit: commitOrEmpty,
  paths: z.array(dataPathSchema),
  reason: z.string(),
});
export type DeclarationShape = z.output<typeof declarationSchema>;

/** Sidecar 两个字段：字节数和带时区的 ISO 8601。只在有的时候出现，否则那一格是 null。 */
export const sidecarSchema = z.strictObject({ size: bytes, modifiedAt: datetime });
export type SidecarShape = z.output<typeof sidecarSchema>;

const sidecars = z.strictObject({
  wal: sidecarSchema.nullable(),
  shm: sidecarSchema.nullable(),
  journal: sidecarSchema.nullable(),
});
export type SidecarsShape = z.output<typeof sidecars>;

/** DataState 恰好八个键。sidecars 只给名字像库文件的路径，其余是 null（规格 DM-32）。 */
export const dataStateSchema = z.strictObject({
  path: z.string(),
  kind: z.enum(["file", "dir"]),
  state: z.enum(["present", "missing", "unreadable"]),
  isDir: z.boolean(),
  size: bytes.nullable(),
  modifiedAt: datetimeOrEmpty,
  sidecars: sidecars.nullable(),
  reason: z.string(),
});
export type DataStateShape = z.output<typeof dataStateSchema>;

/** Audit 恰好三个键：findings 体积大的在前；checkedAt 没有是空串。 */
export const auditSchema = z.strictObject({
  checkedAt: datetimeOrEmpty,
  findings: z.array(z.strictObject({ name: z.string(), sizeBytes: bytes })),
  reason: z.string(),
});
export type AuditShape = z.output<typeof auditSchema>;
export type AuditFinding = AuditShape["findings"][number];

/** BackupSummary 恰好四个键（规格 DM-50）。 */
export const backupSummarySchema = z.strictObject({
  count: z.number().int().min(0),
  latestAt: datetimeOrEmpty,
  latestSize: bytes,
  lastFailedAt: datetimeOrEmpty,
});
export type BackupSummary = z.output<typeof backupSummarySchema>;

/** Location 恰好十三个键。 */
export const locationSchema = z.strictObject({
  bindingId: uuid,
  serverId: uuid,
  serverName: z.string(),
  enabled: z.boolean(),
  deployedCommit: commitOrEmpty,
  deployedAt: datetimeOrEmpty,
  isAuthority: z.boolean(),
  measuredAt: datetimeOrEmpty,
  problem: z.string(),
  declaration: declarationSchema,
  paths: z.array(dataStateSchema),
  audit: auditSchema,
  backup: backupSummarySchema.nullable(),
});
export type LocationShape = z.output<typeof locationSchema>;

/** authority：state 是 single 或 none；none、或者调用者看不见那台服务器时后两个键是空串（规格 DM-05、DM-21）。 */
export const authoritySchema = z.strictObject({
  state: z.enum(["single", "none"]),
  serverId: uuidOrEmpty,
  serverName: z.string(),
});
export type AuthorityShape = z.output<typeof authoritySchema>;

/** ProjectData 恰好五个键。 */
export const projectDataSchema = z.strictObject({
  projectId: uuid,
  slug: z.string(),
  displayName: z.string(),
  authority: authoritySchema,
  locations: z.array(locationSchema),
});
export type ProjectDataShape = z.output<typeof projectDataSchema>;

// ---- 请求与回应 ----

/** 查询串是严格对象：只有可省的 projectId（规格 DM-02）。 */
export const readDataMapQuery = z.strictObject({ projectId: uuid.optional() });

export const dataMapSchema = z.strictObject({
  generatedAt: datetimeOrEmpty,
  projects: z.array(projectDataSchema),
});
export type DataMapShape = z.output<typeof dataMapSchema>;

export const refreshOkSchema = z.strictObject({ ok: z.literal(true) });

/** 名字像库文件的后缀（规格 DM-32）：以这些结尾的路径另报三个侧车。 */
export const DATABASE_SUFFIXES = [".db", ".sqlite", ".sqlite3", ".db3"] as const;
export const looksLikeDatabase = (path: string): boolean =>
  DATABASE_SUFFIXES.some((suffix) => path.endsWith(suffix));
