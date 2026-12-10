import type { ApiFailure } from "@nexus/api-client";
import type {
  AssistantAdapter,
  AssistantConfig,
  CreateAssistantBody,
  UpdateAssistantBody,
} from "./assistants.ts";
import { TASK_NAME_PATTERN, TASK_NAME_RULE } from "./dev-workstation.ts";
import type { Explanation, FailureDetails } from "./failure.ts";
import type { FieldErrors } from "./field-errors.ts";

/**
 * 登记和编辑助手的表单规则（设计 04b 2026-12-02 T-0069；2026-12-10 T-0114 扩 OpenHands 免命令与技能白名单）：
 * 全是纯函数，不渲染页面即可表驱动单测。
 */

export interface AssistantFormState {
  name: string;
  adapter: AssistantAdapter;
  executable: string;
  args: string;
  model: string;
  effort: string;
  resume: boolean;
  envNames: string;
  env: string;
  /** OpenHands 可选技能白名单（一行一个技能短名；可省以保持既有表单夹具向后兼容）。 */
  skills?: string;
}

export type AssistantFormField =
  | "name"
  | "executable"
  | "args"
  | "model"
  | "effort"
  | "envNames"
  | "env"
  | "skills";

export type AssistantFormErrors = FieldErrors<AssistantFormField>;

export const blankAssistantForm = (): AssistantFormState => ({
  name: "",
  adapter: "ndjson",
  executable: "",
  args: "",
  model: "",
  effort: "",
  resume: true,
  envNames: "",
  env: "",
});

export function assistantFormOf(assistant: AssistantConfig): AssistantFormState {
  return {
    name: assistant.name,
    adapter: assistant.adapter,
    executable: assistant.command[0] ?? "",
    args: assistant.command.slice(1).join("\n"),
    model: assistant.model,
    effort: assistant.effort,
    resume: assistant.resume,
    envNames: assistant.envNames.join("\n"),
    env: Object.entries(assistant.env)
      .map(([key, value]) => `${key}=${value}`)
      .join("\n"),
    ...(assistant.skills !== undefined ? { skills: assistant.skills.join("\n") } : {}),
  };
}

function linesOf(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

export function parseArgs(text: string): string[] {
  return linesOf(text);
}

export function parseEnvNames(text: string): string[] {
  return linesOf(text);
}

export function parseSkills(text: string | undefined): string[] {
  return linesOf(text ?? "");
}

export interface EnvParseError {
  error: string;
}

const ENV_LINE_HINT = "要写成「名字=值」，例如 FAKE_TASK_MODE=1";

export function parseEnv(text: string): Record<string, string> | EnvParseError {
  const out: Record<string, string> = {};
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]?.trim() ?? "";
    if (line === "") continue;
    const equals = line.indexOf("=");
    const name = equals < 0 ? line : line.slice(0, equals).trim();
    if (equals < 0 || name === "") return { error: `第 ${String(index + 1)} 行${ENV_LINE_HINT}` };
    out[name] = line.slice(equals + 1);
  }
  return out;
}

/** 页面前置校验：OpenHands 走本机常驻服务免填命令，其余种类校验可执行文件；技能名校验 TASK_NAME_PATTERN。 */
export function assistantFormError(
  state: AssistantFormState,
): { field: AssistantFormField; message: string } | null {
  if (state.name.trim() === "") return { field: "name", message: "请输入名字" };
  if (state.adapter !== "openhands" && state.executable.trim() === "") {
    return { field: "executable", message: "请输入可执行文件" };
  }
  if (state.adapter === "openhands") {
    const skills = parseSkills(state.skills);
    const seen = new Set<string>();
    for (const item of skills) {
      if (!TASK_NAME_PATTERN.test(item)) return { field: "skills", message: TASK_NAME_RULE };
      if (seen.has(item)) return { field: "skills", message: "技能名不许重复" };
      seen.add(item);
    }
  }
  const env = parseEnv(state.env);
  if ("error" in env) return { field: "env", message: env.error };
  return null;
}

function commandOf(state: AssistantFormState): string[] {
  if (state.adapter === "openhands") return [];
  const executable = state.executable.trim();
  return state.adapter === "claude-code" ? [executable] : [executable, ...parseArgs(state.args)];
}

function envOf(state: AssistantFormState): Record<string, string> {
  const env = parseEnv(state.env);
  return "error" in env ? {} : env;
}

export function switchAdapter(
  state: AssistantFormState,
  adapter: AssistantAdapter,
): AssistantFormState {
  if (adapter === "claude-code" && state.executable.trim() === "") {
    return { ...state, adapter, executable: "claude" };
  }
  return { ...state, adapter };
}

export function createBody(state: AssistantFormState): CreateAssistantBody {
  const supportsModel = state.adapter === "claude-code" || state.adapter === "openhands";
  const openhands = state.adapter === "openhands";
  const ndjson = state.adapter === "ndjson";
  const model = state.model.trim();
  const effort = state.effort.trim();
  const env = envOf(state);
  const envNames = parseEnvNames(state.envNames);
  const skills = openhands ? parseSkills(state.skills) : [];
  return {
    name: state.name.trim(),
    adapter: state.adapter,
    command: commandOf(state),
    ...(Object.keys(env).length === 0 ? {} : { env }),
    ...(envNames.length === 0 ? {} : { envNames }),
    ...(supportsModel && model !== "" ? { model } : {}),
    ...(supportsModel && effort !== "" ? { effort } : {}),
    ...(ndjson && !state.resume ? { resume: false } : {}),
    ...(openhands && skills.length > 0 ? { skills } : {}),
  };
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

export function updateBody(
  current: AssistantConfig,
  state: AssistantFormState,
): UpdateAssistantBody | undefined {
  const body: UpdateAssistantBody = {};
  const name = state.name.trim();
  const supportsModel = state.adapter === "claude-code" || state.adapter === "openhands";
  const openhands = state.adapter === "openhands";
  const model = supportsModel ? state.model.trim() : "";
  const effort = supportsModel ? state.effort.trim() : "";
  const resume = state.adapter === "ndjson" ? state.resume : true;
  const env = envOf(state);
  const envNames = [...parseEnvNames(state.envNames)].sort();
  const skills = openhands ? parseSkills(state.skills) : [];
  const currentSkills = current.skills ?? [];

  if (name !== current.name) body.name = name;
  if (state.adapter !== current.adapter) body.adapter = state.adapter;
  if (!same(commandOf(state), current.command)) body.command = commandOf(state);
  if (!same(env, current.env)) body.env = env;
  if (!same(envNames, [...current.envNames].sort())) body.envNames = envNames;
  if (model !== current.model) body.model = model;
  if (effort !== current.effort) body.effort = effort;
  if (resume !== current.resume) body.resume = resume;
  if (!same(skills, currentSkills)) body.skills = skills;
  return Object.keys(body).length === 0 ? undefined : body;
}

export interface SaveFailureView {
  where: "form" | "env";
  title: string;
  detail: string;
  requestId?: string;
  canSave: boolean;
}

const ENV_FIELDS = ["env", "envNames"];

export function saveFailureView(input: {
  mode: "create" | "edit";
  failure: ApiFailure;
  details: FailureDetails;
  text: Explanation;
}): SaveFailureView {
  const { mode, failure, details, text } = input;
  const withRequest = (view: SaveFailureView): SaveFailureView =>
    text.requestId === undefined ? view : { ...view, requestId: text.requestId };
  if (failure.code === "not_found" && mode === "edit") {
    return {
      where: "form",
      title: "这个助手已经被删掉了",
      detail: "填的内容都没有存。关掉对话框，清单会跟着更新。",
      canSave: false,
    };
  }
  if (failure.code === "invalid_request") {
    const issues = details.issues ?? [];
    const inEnv =
      (details.field !== undefined && ENV_FIELDS.includes(details.field)) ||
      issues.some((issue) =>
        ENV_FIELDS.some((field) => issue.path === field || issue.path.startsWith(`${field}.`)),
      );
    const said =
      issues.length > 0 ? issues.map((issue) => issue.message).join("；") : failure.message;
    if (inEnv) return { where: "env", title: "环境变量没存上", detail: said, canSave: true };
    return withRequest({ where: "form", title: text.title, detail: said, canSave: true });
  }
  return withRequest({ where: "form", title: text.title, detail: text.detail, canSave: true });
}
