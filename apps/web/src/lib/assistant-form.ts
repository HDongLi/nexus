import type { ApiFailure } from "@nexus/api-client";
import type {
  AssistantAdapter,
  AssistantConfig,
  CreateAssistantBody,
  UpdateAssistantBody,
} from "./assistants.ts";
import type { Explanation, FailureDetails } from "./failure.ts";
import type { FieldErrors } from "./field-errors.ts";

/**
 * 登记和编辑助手的表单规则（设计 04b「页面」，2026-12-02 T-0069）：表单里几个框的形状、
 * 一行一个的写法怎么拆、发出去之前先挡一遍、每一步的请求体。全是纯函数，为的是不渲染页面就能测
 * （照 server-form.ts 的做法）；对话框的组件只负责装输入框、按这里的结论发请求、把结果交回去。
 *
 * 页面只拦明显的（空名字、必填、解析不了的行）。名字的长度、环境变量名字的式子、值像不像密钥这些
 * 照服务器判（modules/sessions/assistant-rules.ts）：前端不把规则整份抄一遍，服务器的 400 的话原样显示。
 */

/** 表单里所有输入框的原始内容。命令、环境变量两块是「一行一个」的多行框，拆开在下面。 */
export interface AssistantFormState {
  name: string;
  adapter: AssistantAdapter;
  /** 命令的第一项：可执行文件。 */
  executable: string;
  /** 固定参数，一行一个（通用线协议才有）。 */
  args: string;
  /** 模型，留空用它自己的缺省（只对 Claude Code 有意义）。 */
  model: string;
  /** 用力程度，留空用它自己的缺省（只对 Claude Code 有意义）。 */
  effort: string;
  /** 支不支持续接（只对通用线协议有意义；Claude Code 恒支持）。 */
  resume: boolean;
  /** 环境变量「按名字透传」，一行一个名字。 */
  envNames: string;
  /** 环境变量「固定值」，一行一个「名字=值」。 */
  env: string;
}

export type AssistantFormField =
  | "name"
  | "executable"
  | "args"
  | "model"
  | "effort"
  | "envNames"
  | "env";

export type AssistantFormErrors = FieldErrors<AssistantFormField>;

/** 新建时表单的起点：种类缺省通用线协议——今天跑得通的就是它，也是启动配置那份种子的形状。 */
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

/** 编辑时表单预填：十三个键里能改的九样各回各的框。 */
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
  };
}

/** 一行一个：去掉首尾空白，空行不算。参数、名字两种写法共用。 */
function linesOf(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/** 固定参数：一行一个参数。每行本身不含换行，所以「命令是单行、没有控制字符」在界面上结构上成立。 */
export function parseArgs(text: string): string[] {
  return linesOf(text);
}

/** 按名字透传：一行一个名字。名字的式子留给服务器判（这里不拦）。 */
export function parseEnvNames(text: string): string[] {
  return linesOf(text);
}

/** 固定值解析不了时给的那一句：第几行、要怎么写。 */
export interface EnvParseError {
  error: string;
}

const ENV_LINE_HINT = "要写成「名字=值」，例如 FAKE_TASK_MODE=1";

/**
 * 固定值：一行一个「名字=值」。只在第一个等号处分开——值里可以再有等号；值开头的空格是值的一部分（`G= a` 的值是「 a」），
 * 行尾的空白不算值（多行框里看不见，多半是手误，2026-12-02 实现定下）；值可以是空的（`NAME=`）。
 * 没有等号、或名字是空的行解析不了，回是第几行。
 */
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

/**
 * 页面上先挡一遍：不合法回出错的那个字段和一句话，能提交回 null。
 * 只拦明显的——空名字、空的可执行文件、固定值里解析不了的行；其余交给服务器的规则。
 */
export function assistantFormError(
  state: AssistantFormState,
): { field: AssistantFormField; message: string } | null {
  if (state.name.trim() === "") return { field: "name", message: "请输入名字" };
  if (state.executable.trim() === "") return { field: "executable", message: "请输入可执行文件" };
  const env = parseEnv(state.env);
  if ("error" in env) return { field: "env", message: env.error };
  return null;
}

/** 这一种助手实际用的命令：Claude Code 恰好一项（旗标平台自己拼）；通用线协议是可执行文件加固定参数。 */
function commandOf(state: AssistantFormState): string[] {
  const executable = state.executable.trim();
  return state.adapter === "claude-code" ? [executable] : [executable, ...parseArgs(state.args)];
}

function envOf(state: AssistantFormState): Record<string, string> {
  const env = parseEnv(state.env);
  return "error" in env ? {} : env;
}

/**
 * 切换种类（设计 04b「页面」）：切到 Claude Code 时可执行文件空着就填 `claude`（设计指名的缺省），已经填了的不覆盖。
 * 固定参数留在表单里不丢：切回通用线协议时还在；选着 Claude Code 时保存不带它（commandOf 只取一项）。
 */
export function switchAdapter(
  state: AssistantFormState,
  adapter: AssistantAdapter,
): AssistantFormState {
  if (adapter === "claude-code" && state.executable.trim() === "")
    return { ...state, adapter, executable: "claude" };
  return { ...state, adapter };
}

/** 登记的请求体：名字、种类、命令必带；可选的留空就不带这个键。 */
export function createBody(state: AssistantFormState): CreateAssistantBody {
  const claude = state.adapter === "claude-code";
  const model = state.model.trim();
  const effort = state.effort.trim();
  const env = envOf(state);
  const envNames = parseEnvNames(state.envNames);
  return {
    name: state.name.trim(),
    adapter: state.adapter,
    command: commandOf(state),
    ...(Object.keys(env).length === 0 ? {} : { env }),
    ...(envNames.length === 0 ? {} : { envNames }),
    // 模型和用力程度只对 Claude Code 有意义；通用线协议带了服务器回 400（明说比悄悄忽略好排障）。
    ...(claude && model !== "" ? { model } : {}),
    ...(claude && effort !== "" ? { effort } : {}),
    // 续接缺省真：通用线协议关掉才明写；Claude Code 恒为真，明写 false 服务器回 400。
    ...(!claude && !state.resume ? { resume: false } : {}),
  };
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * 改的请求体：只带变了的那几样（没带的键服务器保持原值），一样都没变回 undefined，这一步就不发。
 * - 按名字透传的次序不讲究（服务器排序存）：比的时候两边都排。
 * - 换成通用线协议时模型和用力程度写空串：服务器是对合并后的整体判，不清掉会 400。
 * - 换成 Claude Code 时固定参数自然不带（命令恰好一项），续接写成真。
 */
export function updateBody(
  current: AssistantConfig,
  state: AssistantFormState,
): UpdateAssistantBody | undefined {
  const body: UpdateAssistantBody = {};
  const name = state.name.trim();
  const claude = state.adapter === "claude-code";
  const model = claude ? state.model.trim() : "";
  const effort = claude ? state.effort.trim() : "";
  const resume = claude ? true : state.resume;
  const env = envOf(state);
  const envNames = [...parseEnvNames(state.envNames)].sort();
  if (name !== current.name) body.name = name;
  if (state.adapter !== current.adapter) body.adapter = state.adapter;
  if (!same(commandOf(state), current.command)) body.command = commandOf(state);
  if (!same(env, current.env)) body.env = env;
  if (!same(envNames, [...current.envNames].sort())) body.envNames = envNames;
  if (model !== current.model) body.model = model;
  if (effort !== current.effort) body.effort = effort;
  if (resume !== current.resume) body.resume = resume;
  return Object.keys(body).length === 0 ? undefined : body;
}

/** 保存失败之后对话框的样子：常显的那一句话放在哪一块、还能不能再点保存。 */
export interface SaveFailureView {
  /** form：对话框底部的结果条；env：环境变量那一块里（设计 04b「页面」：像密钥的值被拒时那句话显示在这一块）。 */
  where: "form" | "env";
  title: string;
  detail: string;
  /** 服务器给了请求号才带（exactOptionalPropertyTypes 在册）。 */
  requestId?: string;
  /** 还提不提供「保存」。 */
  canSave: boolean;
}

/** 环境变量两块的字段名：用例点名的 field、校验器的路径前缀都拿它认。 */
const ENV_FIELDS = ["env", "envNames"];

/**
 * 保存失败之后显示什么、放在哪一块、留哪些按钮。对话框不关，原因常显。
 * - 编辑时助手已经不在了（404：对话框开着的时候，另一个管理员把它删掉了）：说清了，只留取消——再点保存只是又一次 404。
 * - 400 里属于环境变量两块的（用例点名 env、envNames；或校验器逐条的话里路径落在 env、envNames 下）：显示在那一块，
 *   逐条的话原样列（校验器给的话比顶上那句「请求参数不合法」具体）；固定值里像密钥的值被拒就是这条路。
 * - 其余照 explainFailure 翻好的说，放底部。
 */
export function saveFailureView(input: {
  mode: "create" | "edit";
  failure: ApiFailure;
  details: FailureDetails;
  /** 那一次失败的翻译（explainFailure 的结果）。 */
  text: Explanation;
}): SaveFailureView {
  const { mode, failure, details, text } = input;
  const withRequest = (view: SaveFailureView): SaveFailureView =>
    text.requestId === undefined ? view : { ...view, requestId: text.requestId };
  if (failure.code === "not_found" && mode === "edit")
    return {
      where: "form",
      title: "这个助手已经被删掉了",
      detail: "填的内容都没有存。关掉对话框，清单会跟着更新。",
      canSave: false,
    };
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
