import type { paths } from "@nexus/api-client";

type ConfigListOk = NonNullable<
  paths["/api/v1/assistants/config"]["get"]["responses"][200]
>["content"]["application/json"];
type ProbeOk = NonNullable<
  paths["/api/v1/assistants/{assistantId}/probe"]["post"]["responses"][200]
>["content"]["application/json"];

/**
 * 设置页「助手」一栏的展示逻辑（设计 04b「页面」，2026-12-02 T-0069）：形状全部来自生成的契约（铁律 2），
 * 这里不手写接口路径和类型。纯函数都在这个文件里，单元测试也在这里；发请求在组件里，表单在 assistant-form.ts。
 */

/** 一条助手配置：恰好十三个键（设计 04b「形状」）。只有管理员的清单、登记、改三条路由上出现。 */
export type AssistantConfig = NonNullable<ConfigListOk>["assistants"][number];

/** 管理员的清单接口的成功回体：按创建时间升序。 */
export type AssistantConfigList = NonNullable<ConfigListOk>;

/** 助手的种类：通用线协议（假助手和任何照线协议说话的脚本），或 Claude Code。 */
export type AssistantAdapter = AssistantConfig["adapter"];

/** 试一下的成功体：二选一——通时恰有 latencyMs 和 reply，不通时恰有 reason。 */
export type ProbeResult = NonNullable<ProbeOk>;

export type CreateAssistantBody = NonNullable<
  paths["/api/v1/assistants"]["post"]["requestBody"]
>["content"]["application/json"];
export type UpdateAssistantBody = NonNullable<
  paths["/api/v1/assistants/{assistantId}"]["patch"]["requestBody"]
>["content"]["application/json"];

/** 配置清单的缓存键：进页面取一次，改完刷新，不轮询（设计 04b「页面」：助手表没有别人在改）。 */
export const assistantConfigsKey: string[] = ["assistants", "config"];

/** 头像字：名字的第一个字。按码点取：一个四字节字符算一个字。 */
export function assistantLetter(name: string): string {
  return Array.from(name)[0] ?? "?";
}

/** 种类在人看来的名字（设计 04b「页面」）。 */
export function adapterLabel(adapter: AssistantAdapter): string {
  return adapter === "claude-code" ? "Claude Code" : "通用线协议";
}

/** 能不能用徽章的样子：色和词。圆点不是唯一的提示，词说清楚（ui-kit StatusBadge 的约定）。 */
export interface AvailabilityInfo {
  tone: "ok" | "fail";
  label: string;
}

/**
 * 此刻能不能用（设计 04b「形状」的 available：可执行文件在不在服务器的 PATH 上，60 秒缓存，不起子进程）。
 * 它为真只说明找得到命令，不保证起得来、连得上模型——所以要另有「试一下」。
 */
export function availabilityInfo(available: boolean): AvailabilityInfo {
  return available ? { tone: "ok", label: "找得到命令" } : { tone: "fail", label: "找不到命令" };
}

/** 找不到命令时行内常显的一句（设计 04b「页面」）。 */
export const UNAVAILABLE_HINT = "检查可执行文件在不在服务器的 PATH 上";

/** 行内结果条的样子（同服务器卡的结果条）。 */
export interface ProbeNote {
  tone: "success" | "error";
  title: string;
  detail: string;
}

/** 用了多少时间：毫秒翻成秒，留一位小数，去掉多余的 .0；不是数按 0 说。 */
export function formatLatency(ms: number): string {
  const seconds = Number.isFinite(ms) ? Math.max(0, ms) / 1000 : 0;
  const text = seconds.toFixed(1);
  return `${text.endsWith(".0") ? text.slice(0, -2) : text} 秒`;
}

/**
 * 试一下的结果翻成行内的一句（设计 04b「页面」）：通是一句成功提示，带用了多久和回话；
 * 不通是 `reason` 那句——它是平台写的人话，页面照转述，不改写也不补充（同验证连接）。
 */
export function probeInfo(result: ProbeResult): ProbeNote {
  if (result.ok)
    return {
      tone: "success",
      title: "通了",
      detail: `用了 ${formatLatency(result.latencyMs)}，回了：${result.reply}`,
    };
  return { tone: "error", title: "不通", detail: result.reason };
}

/** 移除的后果（设计 04b「页面」）：确认态里悬停可见、读屏软件会念；第一下之后行内也常显这一句。 */
export const REMOVE_TITLE = "移除后新会话不能再选它；对话记录都还在";

/** 移除的第一下之后行内常显的那句：就是后果本身，后面加个句号。 */
export function removeArmedText(): string {
  return `${REMOVE_TITLE}。`;
}

/**
 * 清单缓存里换进一条：已有的原位换掉，新的接在末尾。只是提交成功到下一次重取之间的过渡，
 * 真实的次序（按创建时间升序）靠紧跟着的重取。
 */
export function upsertAssistant(
  assistants: readonly AssistantConfig[],
  next: AssistantConfig,
): AssistantConfig[] {
  const exists = assistants.some((item) => item.id === next.id);
  return exists
    ? assistants.map((item) => (item.id === next.id ? next : item))
    : [...assistants, next];
}

/**
 * 设某一条为默认之后清单的样子：只有它带默认，别的几条先摘掉（服务器是先清后立，一个事务）。
 * 提交成功到重取之间，不让两枚「默认」徽章同框。点名的编号不在清单里就什么都不变。
 */
export function withDefault(assistants: readonly AssistantConfig[], id: string): AssistantConfig[] {
  if (!assistants.some((item) => item.id === id)) return [...assistants];
  return assistants.map((item) =>
    item.id === id
      ? { ...item, isDefault: true }
      : item.isDefault
        ? { ...item, isDefault: false }
        : item,
  );
}
