// Windows 任务计划的两个模板怎么填、命令行怎么认（T-0070，2026-12-02）。纯函数，单元测试在 server-tasks.test.ts。
// 模板在 infra/windows/*.xml，占位符 {{USER}}、{{NODE}}、{{APP}}、{{HOME}}、{{LOGON}}。模板里不放注释：和系统
// 自己导出的任务文件长得一样，注册时少一个变量。每个字段为什么那样写，写在 README 的「放到服务器上」。
import { join, resolve } from "node:path";

export type TaskId = "api" | "tunnel" | "install";

/**
 * 登录类型（2026-12-02 编排者真机实测后定下两种）：
 * - S4U：不存口令，没人登录也起。缺省。但有的 Windows 版本上普通账户注册它一律「拒绝访问」，管理员也不行。
 * - Password：存口令（任务计划自己保存在本机的凭据库里），能注册、能运行。口令由 server-task-register.ts 从文件读、
 *   经标准输入喂给注册命令，不进参数、日志和输出。
 */
export type LogonType = "S4U" | "Password";

/** 两条常驻的服务：开机自启；start、stop、status 管的就是这两条。 */
export const TASKS: ReadonlyArray<{ id: TaskId; name: string; template: string }> = [
  { id: "api", name: "nexus2-api", template: "api-task.xml" },
  { id: "tunnel", name: "nexus2-tunnel", template: "tunnel-task.xml" },
];

/**
 * 按需的一条：装依赖。没有触发器，以服务账户的身份在任务计划的会话里跑（`deps` 叫它）。
 * 为什么要经任务计划：SSH 登录的会话里普通账户读不了自己建的目录联接，任务计划的会话里读得了
 * （2026-12-02 真机实测）——装依赖是服务账户自己能做的事，不必找管理员。
 */
export const DEMAND_TASKS: ReadonlyArray<{ id: TaskId; name: string; template: string }> = [
  { id: "install", name: "nexus2-install", template: "install-task.xml" },
];

/** install 注册、uninstall 删除的是全部三条。 */
export const ALL_TASKS: ReadonlyArray<{ id: TaskId; name: string; template: string }> = [
  ...TASKS,
  ...DEMAND_TASKS,
];

export const TEMPLATE_DIR = join(import.meta.dirname, "..", "infra", "windows");

export interface TaskValues {
  /** 以哪个账户运行（已经补全成「计算机\账号」）。 */
  user: string;
  /** node.exe 的全路径：用运行 install 的这一个 node。 */
  node: string;
  /** 代码检出的根目录（tools 的上一级）。 */
  app: string;
  /** server.json 所在的目录。 */
  home: string;
  logon: LogonType;
}

export function escapeXml(text: string): string {
  return text.split("&").join("&amp;").split("<").join("&lt;").split(">").join("&gt;");
}

/** 把模板里的占位符都换掉。换不干净（模板里有个没给的占位符）就抛：宁可注册不上，不注册一个带着花括号路径的任务。 */
export function fillTemplate(template: string, values: TaskValues): string {
  let out = template;
  for (const [key, value] of Object.entries(values)) {
    out = out.split(`{{${key.toUpperCase()}}}`).join(escapeXml(value));
  }
  const left = /\{\{[A-Z_]+\}\}/u.exec(out);
  if (left !== null) throw new Error(`模板里有填不上的占位符：${left[0]}`);
  return out;
}

/** 任务以哪个账户运行：只写账号名时补上计算机名（本机账户的标准写法）；带了 \ 或 @ 的原样。 */
export function qualifiedUser(user: string, computer: string): string {
  return user.includes("\\") || user.includes("@") ? user : `${computer}\\${user}`;
}

/**
 * schtasks /XML 吃的是系统自己导出的那一种：UTF-16LE 带 BOM、声明里写 UTF-16（本机 2026-12-02 导出现成任务对照）。
 * 文件的实际编码和声明对不上，它报「XML 不合法」。模板在仓里是 UTF-8 文本，写出的时候换过来。
 */
export function toUtf16WithBom(text: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
}

/** 生成的任务文件落在 <home>\tasks\<任务名>.xml。 */
export function taskXmlPath(home: string, id: TaskId): string {
  const task = ALL_TASKS.find((candidate) => candidate.id === id);
  const name = task?.name ?? "nexus2-task";
  return join(home, "tasks", `${name}.xml`);
}

export const TASKS_USAGE = [
  "用法：",
  "  node tools/server-tasks.ts <install|uninstall|start|stop|status|deps> --home <目录> [--user <服务账户>] [--logon s4u|password]",
  "    install    填好 infra/windows 的三个模板写到 <目录>\\tasks，再注册任务计划 nexus2-api、nexus2-tunnel、nexus2-install（要管理员）",
  "    uninstall  停掉并删除这三条任务计划（要管理员）",
  "    start      立刻运行两条服务任务（nexus2-api、nexus2-tunnel）",
  "    stop       结束这两条；等几秒还剩着后端或隧道的进程，就按进程树结束",
  "    status     两条服务任务的状态，再探一下后端的健康探测",
  "    deps       装依赖：叫 nexus2-install 这条按需任务以服务账户的身份跑一遍 pnpm install，等它跑完，打出 install.log 的末尾",
  "  --user  只在 install 时要：任务以哪个账户运行。本机账户只写账号名，域账户写 域\\账号。",
  "  --logon 只在 install 时有用，缺省 s4u（不存口令）。password 存口令：口令读 <目录>\\secrets\\<账号>.password 的第一行。",
].join("\n");

export type TasksCommand = "install" | "uninstall" | "start" | "stop" | "status" | "deps";
const COMMANDS: readonly TasksCommand[] = [
  "install",
  "uninstall",
  "start",
  "stop",
  "status",
  "deps",
];
const LOGON_FLAGS: Record<string, LogonType> = { s4u: "S4U", password: "Password" };

export type TasksArgs =
  | { ok: true; command: TasksCommand; home: string; user?: string; logon?: LogonType }
  | { ok: false; reason: string };

export function parseTasksArgs(argv: readonly string[]): TasksArgs {
  let command: TasksCommand | undefined;
  let home: string | undefined;
  let user: string | undefined;
  let logon: LogonType | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    const inline = /^--(home|user|logon)=(.*)$/u.exec(arg);
    const name =
      inline?.[1] ??
      (arg === "--home" || arg === "--user" || arg === "--logon" ? arg.slice(2) : undefined);
    if (name !== undefined) {
      const value = inline === null ? argv[i + 1] : inline[2];
      // 值不能又是一个开关：`--user --home` 是把 --user 漏了。
      if (value === undefined || value === "" || value.startsWith("--")) {
        return { ok: false, reason: `--${name} 后面要跟一个值` };
      }
      if (inline === null) i += 1;
      if (name === "home") home = resolve(value);
      else if (name === "user") user = value;
      else {
        const flag = LOGON_FLAGS[value.toLowerCase()];
        if (flag === undefined) {
          return { ok: false, reason: `--logon 只认 s4u 或 password，不是 ${value}` };
        }
        logon = flag;
      }
    } else if ((COMMANDS as readonly string[]).includes(arg)) {
      if (command !== undefined) return { ok: false, reason: `只要一个动作：${argv.join(" ")}` };
      command = arg as TasksCommand;
    } else {
      return { ok: false, reason: `不认识的参数：${arg}` };
    }
  }
  if (command === undefined) {
    return { ok: false, reason: "缺一个动作：install、uninstall、start、stop、status、deps" };
  }
  if (home === undefined)
    return { ok: false, reason: "缺 --home <目录>（server.json 所在的目录）" };
  if (command === "install" && user === undefined) {
    return { ok: false, reason: "install 要 --user <服务账户>：任务以哪个账户运行" };
  }
  const ok = { ok: true, command, home } as const;
  return {
    ...ok,
    ...(user === undefined ? {} : { user }),
    ...(logon === undefined ? {} : { logon }),
  };
}
