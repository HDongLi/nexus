import type { FaceMode, OidcRuntimeConfig } from "@nexus/identity";
import { join } from "node:path";
import { z } from "zod";
import { aiGatewayEnvFields } from "./config-ai-gateway.ts";
import { backupEnvFields, defaultBackupRoot } from "./config-backup.ts";
import { drExtensionEnvFields, resolveDrExtensionConfig } from "./config-dr-extension.ts";

export { aiGatewayLimitsOf } from "./config-ai-gateway.ts";
export { backupTuningOf, defaultBackupRoot } from "./config-backup.ts";

/**
 * 环境变量是配置的唯一来源（实弹条款 7：不借 root 写配置文件）。
 * 读不出来、读错了就在启动时失败，不留到第一个请求。
 */
const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  /** 默认只听回环：前面有反向代理。本机开发也用回环，页面由开发服务器代理过来。 */
  HOST: z.string().min(1).default("127.0.0.1"),
  PORT: z.coerce.number().int().min(1).max(65535).default(4260),
  /** 端口被占时最多往后试几个（实弹条款 5：不假设端口空闲）。 */
  PORT_ATTEMPTS: z.coerce.number().int().min(1).max(100).default(20),
  /** 给了就连真 Postgres；不给就用进程内的 PGlite。 */
  DATABASE_URL: z.string().min(1).optional(),
  DATA_DIR: z.string().min(1).default(".data"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
  /**
   * 对外地址，形如 https://nexus.example.com，不带路径。写请求的 Origin 要和它对得上（规格 I-37、I-38）。
   * 不配就按请求自己的地址比：开发时页面服务转给后端不改写主机名，所以不用配。
   * 生产必填：反向代理改写了 Host 或者协议，按请求自己的地址比对会对不上。启动时校验，不合法就起不来。
   */
  PUBLIC_ORIGIN: z.string().trim().optional(),
  /** 口令最短长度。改密和建号都查它。只查长度，不查字符种类（规格 I-32）。 */
  PASSWORD_MIN_LENGTH: z.coerce.number().int().min(1).max(128).default(8),
  /**
   * 工程的裸仓库放在哪（规格 P-23）。不给就是 `<DATA_DIR>/projects`。
   * 留空算配错、起不来：一个空的路径配置多半是从模板抄下来忘了填，按「没给」处理会把仓库悄悄放进数据目录。
   */
  PROJECTS_ROOT: z.string().min(1).optional(),
  /**
   * 工程文档的总目录（规格 PD-06，2026-12-03 T-0091）。不给就是 `<DATA_DIR>/project-docs`；留空算配错、起不来（同 PROJECTS_ROOT）。
   * 每个工程的文档目录是它下面以工程编号命名的一个子目录，第一次有人往里写时才建。
   */
  PROJECT_DOCS_ROOT: z.string().min(1).optional(),
  /**
   * 数据工单暂存盘的根目录（设计 09「配置」，2026-12-03 T-0089）：导入收下的文件、导出取回的成品、分片会话的数据都落在这里。
   * 不给就是 `<DATA_DIR>/data-jobs`；启动时建出来。留空算配错、起不来：同一个理由——抄模板忘了填不该把几个 G 的文件悄悄放进数据目录。
   */
  DATA_JOBS_ROOT: z.string().min(1).optional(),
  /**
   * 助手的种子（规格 A-07 勘误，2026-12-02 T-0067；设计 04b 待裁点 9）：JSON 数组，每条的形状由会话模块在
   * 灌种子时逐条校验（规则表在 modules/sessions/assistant-rules.ts）。这里只查「是合法的 JSON 数组」——
   * 不是就当空、不抛（启动后助手表空着，一个助手都没有）：环境变量那份只是首启的方便，不该拖垮整个平台。
   * 要给人看的那句警告由 main.ts 记（loadConfig 没有日志器；assistantsSeedProblem 给它那句话）。
   */
  ASSISTANTS: z
    .string()
    .default("[]")
    .transform((raw) => parseAssistantsSeed(raw)),
  /** 每工程在跑聊天位的上限（规格 A-24，沿用旧值 3）。 */
  CHAT_QUOTA: z.coerce.number().int().min(0).max(1000).default(3),
  /** 每工程在役沙盒的上限（规格 A-45，沿用旧值 2）。 */
  SANDBOX_QUOTA: z.coerce.number().int().min(0).max(1000).default(2),
  /**
   * 部署钥匙文件的位置（规格 RL-14，2026-11-30 随第 6 片进内核）。不给就是平台没有部署钥匙：
   * 验证连接回 409 servers_unconfigured。给了就在启动时查文件在、读得到（deploy-key.ts）；
   * 平台从头到尾不读它的内容，钥匙交给 ssh 自己用（设计 06a 裁决第 5 题）。钥匙必须不带口令。
   * 留空、只剩空白都按没配（同 PUBLIC_ORIGIN）：可选项的空值意思是「不设」。
   */
  DEPLOY_KEY_FILE: z
    .string()
    .trim()
    .optional()
    .transform((value) => (value === "" ? undefined : value)),
  /**
   * 连服务器用哪一个执行器：缺省 ssh（真实实现，起系统的 ssh）；fake 是仓里的假执行器，
   * 只给端到端和手工走查用——它对任何主机都演「通」，所以 NODE_ENV=production 时取它起不来（设计 06a 裁决第 4 题）。
   */
  SERVERS_EXECUTOR: z.enum(["ssh", "fake"]).default("ssh"),
  /**
   * 模型层的凭据（规格 IN-10，2026-12-03 T-0095 随第 8 片进内核；设计 12「组合根怎么接」）：安检问模型层时带上的那一句。
   * 从运行平台那个账号的环境继承，平台的配置文件里不放密钥（和助手凭据同一个口径，设计 04b 待裁点 1）；
   * 平台只在内存里持有它，不进库、日志、事件、响应，状态里只回「配没配」。
   * 留空、只剩空白都按没配（同 PUBLIC_ORIGIN、DEPLOY_KEY_FILE）：可选项的空值意思是「不设」。值本身不 trim。
   */
  INSPECTION_MODEL_CREDENTIAL: z
    .string()
    .optional()
    .transform((value) => (value === undefined || value.trim() === "" ? undefined : value)),
  /**
   * 单次 Git 请求（克隆、拉取、推送）的请求体上限，MiB（规格 GA-16、GA-19，2026-12-02 随 Git 端点进内核）。
   * 缺省 512 是初值，没有量过：上线后拿 projects.git.pushed 和请求日志量一次再调，改的是这里，不是代码。
   * 边缘模板 /git/ 一段的 client_max_body_size 要盖住它（infra/nginx/edge.conf.example）。
   */
  GIT_MAX_BODY_MIB: z.coerce.number().int().min(1).max(65536).default(512),
  /**
   * 单次 Git 请求的时长上限，秒：从起进程那一刻到响应发完（规格 GA-17、GA-19）。缺省 600 是初值。
   * 边缘模板 /git/ 一段的 proxy_read_timeout、proxy_send_timeout 不低于它。
   */
  GIT_TIMEOUT_SECONDS: z.coerce.number().int().min(1).max(3600).default(600),
  /**
   * 部署面模式（规格 PA-24，2026-12-06）：all（缺省，单机全量）、dev（开发面，不挂 /api/auth/check）、
   * prod（生产面，隔离开发面 HTTP 路由、/git/* 与开发面后台循环）。
   */
  NEXUS_FACE_MODE: z.enum(["all", "dev", "prod"]).default("all"),
  /** OIDC 身份中心发行者基址（规格 PA-10、PA-11）；与 CLIENT_ID、CLIENT_SECRET 同存同缺。 */
  OIDC_ISSUER: z
    .string()
    .trim()
    .optional()
    .transform((value) => (value === "" ? undefined : value)),
  OIDC_CLIENT_ID: z
    .string()
    .trim()
    .optional()
    .transform((value) => (value === "" ? undefined : value)),
  /** OIDC 客户端密钥：仅驻留内存，绝不写库、事件、日志或 HTTP 响应（PA-23）。值本身不 trim。 */
  OIDC_CLIENT_SECRET: z
    .string()
    .optional()
    .transform((value) => (value === undefined || value.trim() === "" ? undefined : value)),
  /** 登录页企业按钮展示名称，1..40 码点，缺省「企业账号」。 */
  OIDC_PROVIDER_NAME: z.string().trim().default("企业账号"),
  /** OIDC 授权作用域，空白分隔非空串，缺省 "openid profile"。 */
  OIDC_SCOPES: z.string().trim().default("openid profile"),
  /** OIDC 回调基址；缺省回落 PUBLIC_ORIGIN，启用 OIDC 时两者至少配其一（PA-11）。 */
  OIDC_REDIRECT_BASE: z
    .string()
    .trim()
    .optional()
    .transform((value) => (value === "" ? undefined : value)),
  /** OIDC 回调路径：只允许 /signin-oidc 或 /api/v1/auth/oidc/callback。 */
  OIDC_REDIRECT_PATH: z
    .enum(["/signin-oidc", "/api/v1/auth/oidc/callback"])
    .default("/signin-oidc"),
  /** 可选后端出站反代基址，仅作用于服务端 token/userinfo 请求，绝不影响浏览器跳转（PA-12、PA-20）。 */
  OIDC_RELAY_BASE: z
    .string()
    .trim()
    .optional()
    .transform((value) => (value === "" ? undefined : value)),
  /** 显式为真时允许非管理员无绑定本地账号首登自动认领；管理员永不自动认领（PA-18）。 */
  OIDC_AUTO_CLAIM_NON_ADMIN: z.string().trim().optional(),
  ...backupEnvFields,
  ...aiGatewayEnvFields,
  ...drExtensionEnvFields,
});

/** 工程仓库根目录的缺省值：数据目录下的 projects（规格 P-23）。 */
export function defaultProjectsRoot(dataDir: string): string {
  return join(dataDir, "projects");
}

/** 工程文档总目录的缺省值：数据目录下的 project-docs（规格 PD-06）。 */
export function defaultProjectDocsRoot(dataDir: string): string {
  return join(dataDir, "project-docs");
}

/** 数据工单暂存根的缺省值：数据目录下的 data-jobs（设计 09「配置」，同 PROJECTS_ROOT 的做法）。 */
export function defaultDataJobsRoot(dataDir: string): string {
  return join(dataDir, "data-jobs");
}

/**
 * ASSISTANTS 只认到「是合法的 JSON 数组」：是就原样交出去（每项是没校验的 JSON，灌种子时逐条过规则）；
 * 不是就当空数组、不抛（2026-12-02 T-0067，设计 04b 待裁点 9：坏配置不挡启动）。
 */
export function parseAssistantsSeed(raw: string): readonly unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return [];
  }
  return Array.isArray(parsed) ? parsed : [];
}

/** 启动配置里的助手种子哪里不对（给日志的那句话）；没错回 undefined。没设、空串、`[]` 都算没错（空值意思是「不设」，同 PUBLIC_ORIGIN）。 */
export function assistantsSeedProblem(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return "不是合法的 JSON，当成空的";
  }
  return Array.isArray(parsed) ? undefined : "不是 JSON 数组，当成空的";
}

/** 两个上限换算成工程模块的形状（字节和毫秒）。配置在启动时已经校验过，这里只做乘法。 */
export function gitLimitsOf(config: Pick<Config, "GIT_MAX_BODY_MIB" | "GIT_TIMEOUT_SECONDS">): {
  maxBodyBytes: number;
  timeoutMs: number;
} {
  return {
    maxBodyBytes: config.GIT_MAX_BODY_MIB * 1024 * 1024,
    timeoutMs: config.GIT_TIMEOUT_SECONDS * 1000,
  };
}

export type Config = Omit<
  z.output<typeof schema>,
  "OIDC_AUTO_CLAIM_NON_ADMIN" | "NEXUS_FACE_MODE"
> & {
  PROJECTS_ROOT: string;
  PROJECT_DOCS_ROOT: string;
  DATA_JOBS_ROOT: string;
  BACKUP_ROOT: string;
  NEXUS_FACE_MODE: FaceMode;
  OIDC_AUTO_CLAIM_NON_ADMIN: boolean;
  /** 仅当 OIDC 必填配置齐全且校验通过时有值，否则为 undefined（PA-10、PA-11）。 */
  oidc: OidcRuntimeConfig | undefined;
  drExtension: ReturnType<typeof resolveDrExtensionConfig>;
};

const CONTROL_CHAR = /\p{Cc}/u;

/** 校验 OIDC 地址（ISSUER / REDIRECT_BASE / RELAY_BASE）：允许路径前缀，禁查询串、片段与账号，去尾斜杠。 */
export function parseOidcUrl(value: string | undefined): string | undefined {
  if (value === undefined || value === "") return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("不是合法的地址");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("协议只能是 http 或 https");
  }
  if (url.username !== "" || url.password !== "") throw new Error("不能带账号和口令");
  if (url.search !== "" || url.hash !== "") throw new Error("不能带查询串或片段");
  return url.href.replace(/\/+$/, "");
}

function parseBooleanFlag(value: string | undefined): boolean {
  if (value === undefined || value === "") return false;
  const lower = value.toLowerCase();
  if (lower === "true" || lower === "1") return true;
  if (lower === "false" || lower === "0") return false;
  throw new Error("只能是 true、false、1 或 0");
}

function validateOidcProviderName(name: string): string {
  const length = Array.from(name).length;
  if (length < 1 || length > 40 || CONTROL_CHAR.test(name)) {
    throw new Error("必须是 1 到 40 个不含控制字符的字符");
  }
  return name;
}

function validateOidcScopes(scopes: string): string {
  if (scopes.length === 0 || CONTROL_CHAR.test(scopes)) {
    throw new Error("必须是非空且不含控制字符的作用域串");
  }
  return scopes.replace(/\s+/g, " ");
}

function buildOidcConfig(
  data: z.output<typeof schema>,
  publicOrigin: string | undefined,
): {
  issuer: string | undefined;
  redirectBase: string | undefined;
  relayBase: string | undefined;
  providerName: string;
  scopes: string;
  autoClaimNonAdmin: boolean;
  oidc: OidcRuntimeConfig | undefined;
} {
  const parseField = <T>(name: string, fn: () => T): T => {
    try {
      return fn();
    } catch (err) {
      throw new Error(`环境变量不合法：\n${name}: ${(err as Error).message}`, { cause: err });
    }
  };
  const providerName = parseField("OIDC_PROVIDER_NAME", () =>
    validateOidcProviderName(data.OIDC_PROVIDER_NAME),
  );
  const scopes = parseField("OIDC_SCOPES", () => validateOidcScopes(data.OIDC_SCOPES));
  const autoClaimNonAdmin = parseField("OIDC_AUTO_CLAIM_NON_ADMIN", () =>
    parseBooleanFlag(data.OIDC_AUTO_CLAIM_NON_ADMIN),
  );
  const issuer = parseField("OIDC_ISSUER", () => parseOidcUrl(data.OIDC_ISSUER));
  const redirectBase = parseField("OIDC_REDIRECT_BASE", () =>
    parseOidcUrl(data.OIDC_REDIRECT_BASE),
  );
  const relayBase = parseField("OIDC_RELAY_BASE", () => parseOidcUrl(data.OIDC_RELAY_BASE));

  const core: Array<[string, string | undefined]> = [
    ["OIDC_ISSUER", issuer],
    ["OIDC_CLIENT_ID", data.OIDC_CLIENT_ID],
    ["OIDC_CLIENT_SECRET", data.OIDC_CLIENT_SECRET],
  ];
  const presentCount = core.filter(([, v]) => v !== undefined).length;
  if (presentCount > 0 && presentCount < core.length) {
    const missing = core.filter(([, v]) => v === undefined).map(([k]) => k);
    throw new Error(
      `环境变量不合法：\n${missing.join(", ")}: OIDC 配置不完整，必须同时提供 OIDC_ISSUER、OIDC_CLIENT_ID 与 OIDC_CLIENT_SECRET`,
    );
  }
  if (presentCount === 0) {
    return {
      issuer,
      redirectBase,
      relayBase,
      providerName,
      scopes,
      autoClaimNonAdmin,
      oidc: undefined,
    };
  }
  const effectiveRedirectBase = redirectBase ?? publicOrigin;
  if (effectiveRedirectBase === undefined) {
    throw new Error(
      "环境变量不合法：\nOIDC_REDIRECT_BASE: 启用 OIDC 时必须配置 OIDC_REDIRECT_BASE 或 PUBLIC_ORIGIN 作为回调基址",
    );
  }
  return {
    issuer,
    redirectBase,
    relayBase,
    providerName,
    scopes,
    autoClaimNonAdmin,
    oidc: {
      issuer: issuer!,
      clientId: data.OIDC_CLIENT_ID!,
      clientSecret: data.OIDC_CLIENT_SECRET!,
      providerName,
      scopes,
      redirectUri: `${effectiveRedirectBase}${data.OIDC_REDIRECT_PATH}`,
      ...(relayBase === undefined ? {} : { relayBase }),
      autoClaimNonAdmin,
    },
  };
}

/**
 * 校验对外地址：http 或 https、有主机名、不带路径、查询串、片段和账号（规格 I-38）。
 * 末尾一个斜杠和没有斜杠是同一个地址，收下；回的是规范形式（小写的主机名，去掉默认端口）。
 * 空串按没配处理：shell 里 `PUBLIC_ORIGIN=` 留空，意思是「不设」。
 */
export function parsePublicOrigin(value: string | undefined): string | undefined {
  if (value === undefined || value === "") return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("不是合法的地址");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new Error("协议只能是 http 或 https");
  if (url.username !== "" || url.password !== "") throw new Error("不能带账号和口令");
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") {
    throw new Error("不能带路径、查询串或片段");
  }
  return url.origin;
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
    throw new Error(`环境变量不合法：\n${lines.join("\n")}`);
  }
  let publicOrigin: string | undefined;
  try {
    publicOrigin = parsePublicOrigin(parsed.data.PUBLIC_ORIGIN);
  } catch (err) {
    throw new Error(`环境变量不合法：\nPUBLIC_ORIGIN: ${(err as Error).message}`, { cause: err });
  }
  // 两项配置对不上，单看哪一项都合法，所以放在各项校验之后（设计 06a 裁决第 4 题）。
  if (parsed.data.NODE_ENV === "production" && parsed.data.SERVERS_EXECUTOR === "fake") {
    throw new Error(
      "环境变量不合法：\nSERVERS_EXECUTOR: 生产环境（NODE_ENV=production）不能用假执行器 fake，只能是 ssh；fake 只给端到端和手工走查用",
    );
  }
  const oidcResolved = buildOidcConfig(parsed.data, publicOrigin);
  return {
    ...parsed.data,
    PUBLIC_ORIGIN: publicOrigin,
    PROJECTS_ROOT: parsed.data.PROJECTS_ROOT ?? defaultProjectsRoot(parsed.data.DATA_DIR),
    PROJECT_DOCS_ROOT:
      parsed.data.PROJECT_DOCS_ROOT ?? defaultProjectDocsRoot(parsed.data.DATA_DIR),
    DATA_JOBS_ROOT: parsed.data.DATA_JOBS_ROOT ?? defaultDataJobsRoot(parsed.data.DATA_DIR),
    BACKUP_ROOT: parsed.data.BACKUP_ROOT ?? defaultBackupRoot(parsed.data.DATA_DIR),
    OIDC_ISSUER: oidcResolved.issuer,
    OIDC_PROVIDER_NAME: oidcResolved.providerName,
    OIDC_SCOPES: oidcResolved.scopes,
    OIDC_REDIRECT_BASE: oidcResolved.redirectBase,
    OIDC_RELAY_BASE: oidcResolved.relayBase,
    OIDC_AUTO_CLAIM_NON_ADMIN: oidcResolved.autoClaimNonAdmin,
    oidc: oidcResolved.oidc,
    drExtension: resolveDrExtensionConfig(parsed.data, parsed.data.NODE_ENV, parsed.data.DATA_DIR),
  };
}
