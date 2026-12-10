import type { paths } from "@nexus/api-client";

type ConfigListOk = NonNullable<
  paths["/api/v1/assistants/config"]["get"]["responses"][200]
>["content"]["application/json"];
type ProbeOk = NonNullable<
  paths["/api/v1/assistants/{assistantId}/probe"]["post"]["responses"][200]
>["content"]["application/json"];

/**
 * 设置页「助手」一栏的展示逻辑（设计 04b「页面」2026-12-02 T-0069；2026-12-10 T-0114 扩 OpenHands 种类）：
 * 形状全部来自生成的契约（铁律 2），不手写接口路径和类型。
 */

export type AssistantConfig = NonNullable<ConfigListOk>["assistants"][number];
export type AssistantConfigList = NonNullable<ConfigListOk>;
export type AssistantAdapter = AssistantConfig["adapter"];
export type ProbeResult = NonNullable<ProbeOk>;

export type CreateAssistantBody = NonNullable<
  paths["/api/v1/assistants"]["post"]["requestBody"]
>["content"]["application/json"];
export type UpdateAssistantBody = NonNullable<
  paths["/api/v1/assistants/{assistantId}"]["patch"]["requestBody"]
>["content"]["application/json"];

export const assistantConfigsKey: string[] = ["assistants", "config"];

export function assistantLetter(name: string): string {
  return Array.from(name)[0] ?? "?";
}

/** 种类在人看来的名字（2026-12-10 T-0114 增 OpenHands）。 */
export function adapterLabel(adapter: AssistantAdapter): string {
  if (adapter === "claude-code") return "Claude Code";
  if (adapter === "openhands") return "OpenHands";
  return "通用线协议";
}

export interface AvailabilityInfo {
  tone: "ok" | "fail";
  label: string;
}

/** 此刻能不能用：OpenHands 看本机回环常驻服务 `/health`，其余看服务器 PATH 可执行文件（2026-12-10 T-0114）。 */
export function availabilityInfo(available: boolean, adapter?: AssistantAdapter): AvailabilityInfo {
  if (adapter === "openhands") {
    return available ? { tone: "ok", label: "服务在线" } : { tone: "fail", label: "服务未就绪" };
  }
  return available ? { tone: "ok", label: "找得到命令" } : { tone: "fail", label: "找不到命令" };
}

export const UNAVAILABLE_HINT = "检查可执行文件在不在服务器的 PATH 上";
export const OPENHANDS_UNAVAILABLE_HINT = "检查平台常驻 OpenHands 服务是否已启动且回环地址可达";

export function unavailableHint(adapter?: AssistantAdapter): string {
  return adapter === "openhands" ? OPENHANDS_UNAVAILABLE_HINT : UNAVAILABLE_HINT;
}

export interface ProbeNote {
  tone: "success" | "error";
  title: string;
  detail: string;
}

export function formatLatency(ms: number): string {
  const seconds = Number.isFinite(ms) ? Math.max(0, ms) / 1000 : 0;
  const text = seconds.toFixed(1);
  return `${text.endsWith(".0") ? text.slice(0, -2) : text} 秒`;
}

export function probeInfo(result: ProbeResult): ProbeNote {
  if (result.ok) {
    return {
      tone: "success",
      title: "通了",
      detail: `用了 ${formatLatency(result.latencyMs)}，回了：${result.reply}`,
    };
  }
  return { tone: "error", title: "不通", detail: result.reason };
}

export const REMOVE_TITLE = "移除后新会话不能再选它；对话记录都还在";

export function removeArmedText(): string {
  return `${REMOVE_TITLE}。`;
}

export function upsertAssistant(
  assistants: readonly AssistantConfig[],
  next: AssistantConfig,
): AssistantConfig[] {
  const exists = assistants.some((item) => item.id === next.id);
  return exists
    ? assistants.map((item) => (item.id === next.id ? next : item))
    : [...assistants, next];
}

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
