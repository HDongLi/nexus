import { join } from "node:path";
import { z } from "zod";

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
   * 助手清单是配置，不是注册表（规格 A-07，2026-11-29 随第 4 片进内核）：JSON 数组，每条是编号、名字、
   * 怎么拉起，可选声明支不支持续接（resume）、要给代理进程的环境变量（env）。
   * 代码里不写死任何一家助手的名字、位置、旗标。启动时校验形状，不合法起不来。
   */
  ASSISTANTS: z
    .string()
    .default("[]")
    .transform((raw, ctx) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw) as unknown;
      } catch {
        ctx.addIssue({ code: "custom", message: "不是合法的 JSON" });
        return [];
      }
      const entry = z.strictObject({
        id: z.string().min(1),
        name: z.string().min(1),
        command: z.array(z.string().min(1)).min(1),
        resume: z.boolean().optional(),
        env: z.record(z.string(), z.string()).optional(),
      });
      const check = z.array(entry).safeParse(parsed);
      if (!check.success) {
        const lines = check.error.issues.map((issue) => issue.path.join(".")).join("、");
        ctx.addIssue({ code: "custom", message: `不是合法的助手清单（${lines}）` });
        return [];
      }
      const ids = new Set<string>();
      for (const assistant of check.data) {
        if (ids.has(assistant.id)) {
          ctx.addIssue({ code: "custom", message: `助手编号重复：${assistant.id}` });
          return [];
        }
        ids.add(assistant.id);
      }
      return check.data;
    }),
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
});

/** 工程仓库根目录的缺省值：数据目录下的 projects（规格 P-23）。 */
export function defaultProjectsRoot(dataDir: string): string {
  return join(dataDir, "projects");
}

export type Config = z.output<typeof schema> & { PROJECTS_ROOT: string };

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
  return {
    ...parsed.data,
    PUBLIC_ORIGIN: publicOrigin,
    PROJECTS_ROOT: parsed.data.PROJECTS_ROOT ?? defaultProjectsRoot(parsed.data.DATA_DIR),
  };
}
