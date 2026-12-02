// 平台的服务器形态：server.json 怎么读、怎么校验、给后端的环境变量怎么拼（T-0070，2026-12-02）。
// 纯函数，单元测试表驱动（serve.test.ts）。配置文件不入仓：真实地址、账号、口令只住在服务器上。
// 校验是手写的显式函数，不用 zod：根依赖里没有它，不为工具层再引一个依赖、改锁文件（编排者 2026-12-02 定）。
// 报错只说哪一项、哪里不对，不回显值：databaseUrl 里带着库的口令（实弹条款 7）。
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

/** 到边缘的反向隧道（ssh -R）。四样必填的地址和两个文件都在 server.json 的 tunnel 段里。 */
export interface TunnelConfig {
  /** 边缘上的登录名。 */
  user: string;
  /** 公网门地址。 */
  host: string;
  /** 边缘的 ssh 端口。 */
  port: number;
  /** 隧道在边缘的落点：边缘的 nginx 把 /api/ 转到它的 127.0.0.1:<remotePort>。 */
  remotePort: number;
  /** 私钥文件（不带口令），绝对路径。 */
  keyFile: string;
  /** 主机指纹文件，绝对路径。StrictHostKeyChecking=yes，第一次连接的指纹由人核对后放进去。 */
  knownHostsFile: string;
}

/** 一台服务器的配置。相对路径都已经按 home 解析成绝对路径。 */
export interface ServerConfig {
  /** server.json 所在的目录，绝对路径。 */
  home: string;
  /** 后端听的端口。只听 127.0.0.1；隧道和边缘都指死这个端口，所以不给后端回落（PORT_ATTEMPTS=1）。 */
  port: number;
  /** 对外地址（协议加主机加端口，不带路径），给后端的 PUBLIC_ORIGIN。 */
  publicOrigin: string;
  dataDir: string;
  projectsRoot: string;
  logDir: string;
  deployKeyFile?: string;
  databaseUrl?: string;
  /** 助手清单（ASSISTANTS 的种子）。这里只认到「是数组、每项是对象」；每一项的形状由后端启动时校验。 */
  assistants?: readonly unknown[];
  tunnel?: TunnelConfig;
}

export type ConfigResult = { ok: true; config: ServerConfig } | { ok: false; problems: string[] };

const ROOT_KEYS = [
  "port",
  "publicOrigin",
  "dataDir",
  "projectsRoot",
  "logDir",
  "deployKeyFile",
  "databaseUrl",
  "assistants",
  "tunnel",
] as const;
const TUNNEL_KEYS = ["user", "host", "port", "remotePort", "keyFile", "knownHostsFile"] as const;

export function serverConfigFile(home: string): string {
  return join(home, "server.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unknownKeys(
  raw: Record<string, unknown>,
  known: readonly string[],
  where: string,
): string[] {
  return Object.keys(raw)
    .filter((key) => !known.includes(key))
    .map((key) => `${where}不认识的键：${key}（拼错了？多出来的一项不生效，所以干脆不起）`);
}

/** 一段非空的字符串。缺了（必填时）、不是字符串、只剩空白，各说一句，回 undefined。 */
function text(
  raw: Record<string, unknown>,
  key: string,
  required: boolean,
  problems: string[],
): string | undefined {
  const value = raw[key];
  if (value === undefined) {
    if (required) problems.push(`缺少必填的一项：${key}`);
    return undefined;
  }
  if (typeof value !== "string" || value.trim() === "") {
    problems.push(`${key}：要是一个非空的字符串`);
    return undefined;
  }
  return value;
}

/** 1 到 65535 的整数。小数、字符串、越界都不收：端口号没有「差不多」。 */
function portNumber(
  raw: Record<string, unknown>,
  key: string,
  required: boolean,
  problems: string[],
): number | undefined {
  const value = raw[key];
  if (value === undefined) {
    if (required) problems.push(`缺少必填的一项：${key}`);
    return undefined;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) {
    problems.push(`${key}：要是 1 到 65535 的整数（JSON 里不加引号）`);
    return undefined;
  }
  return value;
}

/** 路径：相对的按 home 解析成绝对路径，绝对的原样。后端的工作目录是 apps\api，不给相对路径留歧义。 */
function pathIn(
  raw: Record<string, unknown>,
  key: string,
  required: boolean,
  problems: string[],
  home: string,
): string | undefined {
  const value = text(raw, key, required, problems);
  return value === undefined ? undefined : resolve(home, value);
}

/**
 * 对外地址的规矩和后端的 parsePublicOrigin 一模一样（apps/api/src/config.ts）：http 或 https、不带路径、
 * 查询串、片段和账号。这里先拦一道，为的是 server.json 的错在 server.json 这一层说清楚，不用去翻 api.log。
 */
function parseOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("不是合法的地址（形如 https://<域名>）");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new Error("协议只能是 http 或 https");
  if (url.username !== "" || url.password !== "") throw new Error("不能带账号和口令");
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") {
    throw new Error("不能带路径、查询串或片段");
  }
  return url.origin;
}

function validateTunnel(
  raw: unknown,
  home: string,
): { ok: true; value: TunnelConfig } | { ok: false; problems: string[] } {
  if (!isRecord(raw))
    return { ok: false, problems: ["tunnel：要是一个对象（花括号括起来的那一种）"] };
  const problems = unknownKeys(raw, TUNNEL_KEYS, "tunnel 里");
  const user = text(raw, "user", true, problems);
  const host = text(raw, "host", true, problems);
  const port = portNumber(raw, "port", true, problems);
  const remotePort = portNumber(raw, "remotePort", true, problems);
  const keyFile = pathIn(raw, "keyFile", true, problems, home);
  const knownHostsFile = pathIn(raw, "knownHostsFile", true, problems, home);
  if (
    user === undefined ||
    host === undefined ||
    port === undefined ||
    remotePort === undefined ||
    keyFile === undefined ||
    knownHostsFile === undefined
  ) {
    return { ok: false, problems };
  }
  // 账号和主机拼进 user@host 交给 ssh，中间夹着空白的话 ssh 认不出来；在这里说清是哪一项。
  for (const [key, value] of [
    ["user", user],
    ["host", host],
  ] as const) {
    if (/\s/u.test(value)) problems.push(`tunnel.${key}：不能带空白`);
  }
  if (user.includes("@")) problems.push("tunnel.user：只写账号本身，不带 @ 和主机");
  return problems.length > 0
    ? { ok: false, problems }
    : { ok: true, value: { user, host, port, remotePort, keyFile, knownHostsFile } };
}

/** 校验一份 server.json（已经解析成对象）。所有的问题一次列全，改的时候不用改一项跑一次。 */
export function validateServerConfig(raw: unknown, home: string): ConfigResult {
  if (!isRecord(raw)) {
    return { ok: false, problems: ["server.json 的顶层要是一个对象（花括号括起来的那一种）"] };
  }
  const problems = unknownKeys(raw, ROOT_KEYS, "");
  const port = portNumber(raw, "port", true, problems);
  const originText = text(raw, "publicOrigin", true, problems);
  const dataDir = pathIn(raw, "dataDir", true, problems, home);
  const projectsRoot = pathIn(raw, "projectsRoot", true, problems, home);
  const logDir = pathIn(raw, "logDir", true, problems, home);
  const deployKeyFile = pathIn(raw, "deployKeyFile", false, problems, home);
  const databaseUrl = text(raw, "databaseUrl", false, problems);

  let publicOrigin: string | undefined;
  if (originText !== undefined) {
    try {
      publicOrigin = parseOrigin(originText);
    } catch (err) {
      problems.push(`publicOrigin：${(err as Error).message}`);
    }
  }

  let assistants: readonly unknown[] | undefined;
  if (raw.assistants !== undefined) {
    if (!Array.isArray(raw.assistants)) {
      problems.push("assistants：要是一个数组（方括号括起来的那一种）");
    } else {
      assistants = raw.assistants;
      raw.assistants.forEach((item, i) => {
        if (!isRecord(item)) problems.push(`assistants：第 ${String(i + 1)} 项不是对象`);
      });
    }
  }

  let tunnel: TunnelConfig | undefined;
  if (raw.tunnel !== undefined) {
    const checked = validateTunnel(raw.tunnel, home);
    if (checked.ok) tunnel = checked.value;
    else problems.push(...checked.problems);
  }

  if (
    port === undefined ||
    publicOrigin === undefined ||
    dataDir === undefined ||
    projectsRoot === undefined ||
    logDir === undefined ||
    problems.length > 0
  ) {
    return { ok: false, problems };
  }
  return {
    ok: true,
    config: {
      home,
      port,
      publicOrigin,
      dataDir,
      projectsRoot,
      logDir,
      ...(deployKeyFile === undefined ? {} : { deployKeyFile }),
      ...(databaseUrl === undefined ? {} : { databaseUrl }),
      ...(assistants === undefined ? {} : { assistants }),
      ...(tunnel === undefined ? {} : { tunnel }),
    },
  };
}

/** 读 <目录>\server.json 并校验。文件不在、不是 JSON 都算不合法，原因写清；解析器的原话不带出来（可能带着口令）。 */
export async function loadServerConfig(home: string): Promise<ConfigResult> {
  const file = serverConfigFile(home);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return {
      ok: false,
      problems: [
        code === "ENOENT"
          ? `没有 ${file}：这一台服务器的配置要放在这里`
          : `读不了 ${file}（${code ?? "未知错误"}）`,
      ],
    };
  }
  // 记事本存的 UTF-8 带 BOM，JSON.parse 见到它就报错：去掉再解析。
  let raw: unknown;
  try {
    raw = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) as unknown;
  } catch (err) {
    const at = /line (\d+) column (\d+)/u.exec((err as Error).message);
    return {
      ok: false,
      problems: [
        `server.json 不是合法的 JSON${at === null ? "" : `（第 ${at[1]} 行第 ${at[2]} 列附近）`}`,
      ],
    };
  }
  return validateServerConfig(raw, home);
}

/**
 * 给后端的环境变量。变量名的含义见 apps/api/src/config.ts。
 * 其余的环境变量原样继承（PATH、用户目录这些它起子进程要用），这里列出的几项以 server.json 为准。
 * PORT_ATTEMPTS=1 是刻意的：隧道和边缘都指死了 port，后端悄悄挪到下一个端口，外面就打不到它了；
 * 被占了就起失败，靠 serve.ts 的退避重试（实弹条款 5「不假设端口空闲」在服务器形态下的落法）。
 */
export function backendEnv(config: ServerConfig, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...base,
    NODE_ENV: "production",
    HOST: "127.0.0.1",
    PORT: String(config.port),
    PORT_ATTEMPTS: "1",
    DATA_DIR: config.dataDir,
    PROJECTS_ROOT: config.projectsRoot,
    LOG_LEVEL: "info",
    PUBLIC_ORIGIN: config.publicOrigin,
    ...(config.deployKeyFile === undefined ? {} : { DEPLOY_KEY_FILE: config.deployKeyFile }),
    ...(config.databaseUrl === undefined ? {} : { DATABASE_URL: config.databaseUrl }),
    ...(config.assistants === undefined ? {} : { ASSISTANTS: JSON.stringify(config.assistants) }),
  };
}

export type ServerArgs = { ok: true; home: string; print: boolean } | { ok: false; reason: string };

/** serve.ts 和 tunnel.ts 的命令行：`--home <目录>`（或 `--home=<目录>`）必给，`--print-env` / `--print` 可选。 */
export function parseServerArgs(argv: readonly string[], printFlag: string): ServerArgs {
  let home: string | undefined;
  let print = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === "--home" || arg.startsWith("--home=")) {
      const inline = arg !== "--home";
      const value = inline ? arg.slice("--home=".length) : argv[i + 1];
      if (value === undefined || value === "" || value.startsWith("--")) {
        return { ok: false, reason: "--home 后面要跟目录" };
      }
      if (!inline) i += 1;
      home = resolve(value);
    } else if (arg === printFlag) {
      print = true;
    } else {
      return { ok: false, reason: `不认识的参数：${arg}` };
    }
  }
  if (home === undefined)
    return { ok: false, reason: "缺 --home <目录>（server.json 所在的目录）" };
  return { ok: true, home, print };
}
