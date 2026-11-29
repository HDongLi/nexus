import type { FieldErrors } from "./field-errors.ts";
import type {
  CreateServerBody,
  Server,
  ServerSettings,
  SetSettingsBody,
  UpdateServerBody,
} from "./servers.ts";

/**
 * 登记和编辑表单的规则（设计 06a「页面」，2026-11-30 T-0050）：表单里八个框的形状、发出去之前先挡一遍、
 * 每一步的请求体、保存分几步。全是纯函数，为的是不渲染页面就能测（本仓的单元测试只测纯函数）；
 * 对话框的组件只负责装输入框、按这里的结论发请求、把结果交回去。
 */

/** 八个输入框都是串：端口也先当串存——人还在输入的时候它不一定是整数。 */
export interface ServerFormState {
  name: string;
  baseUrl: string;
  avatar: string;
  note: string;
  user: string;
  host: string;
  port: string;
  appRoot: string;
}

export type ServerFormField = keyof ServerFormState;
export type ServerFormErrors = FieldErrors<ServerFormField>;

/** 下面几条上限和式子同服务器模块的规则（规格 RL-11 到 RL-13）：页面先挡一遍，服务器仍把关。 */
const NAME_MAX = 64;
const AVATAR_MAX = 2;
const NOTE_MAX = 2000;
const APP_ROOT_MAX = 1024;
const USER_MAX = 64;
const HOST_MAX = 253;
const PORT_MIN = 1;
const PORT_MAX = 65535;
const USER_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const HOST_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;
const BRACKETED_IPV6 = /^\[[0-9A-Fa-f:.]+\]$/;
const APP_ROOT = /^\/(?:[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)*\/?$/;
const WHITESPACE = /\s/u;

const codepoints = (value: string): number => Array.from(value).length;

export const blankServerForm = (): ServerFormState => ({
  name: "",
  baseUrl: "",
  avatar: "",
  note: "",
  user: "",
  host: "",
  port: "",
  appRoot: "",
});

/** 编辑时表单预填：四样是服务器现在的值，连接的两样是这台现在的设置（没配档案，三个框都空着）。 */
export function serverFormOf(server: Server, settings: ServerSettings): ServerFormState {
  const connection = settings.connection;
  return {
    name: server.name,
    baseUrl: server.baseUrl,
    avatar: server.avatar,
    note: server.note,
    user: connection?.user ?? "",
    host: connection?.host ?? "",
    port: connection === null ? "" : String(connection.port),
    appRoot: settings.appRoot,
  };
}

/**
 * 入口地址的规范形式，同服务器的规则：空（或全是空白）是没有，回 ""；合法的回小写的主机名、去掉默认端口
 * 和末尾斜杠；不合法回 undefined。
 */
export function baseUrlOf(raw: string): string | undefined {
  const value = raw.trim();
  if (value === "") return "";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (url.username !== "" || url.password !== "") return undefined;
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") return undefined;
  return url.origin;
}

function hostAccepted(raw: string): boolean {
  if (raw.length < 1 || raw.length > HOST_MAX) return false;
  if (WHITESPACE.test(raw) || raw.includes("/") || raw.includes("@")) return false;
  if (raw.startsWith("[")) return BRACKETED_IPV6.test(raw);
  return raw.split(".").every((label) => HOST_LABEL.test(label));
}

function appRootAccepted(raw: string): boolean {
  return raw === "" || (raw.length <= APP_ROOT_MAX && !raw.includes("..") && APP_ROOT.test(raw));
}

/** 连接档案填了几个框（去掉首尾空白后不算空的）。 */
const filledCount = (state: Pick<ServerFormState, "user" | "host" | "port">): number =>
  [state.user, state.host, state.port].filter((value) => value.trim() !== "").length;

/** 连接档案三样都填了才算有（整体替换时交给服务器的是一个完整的档案，规格 RL-13）。 */
const profileFilled = (state: Pick<ServerFormState, "user" | "host" | "port">): boolean =>
  filledCount(state) === 3;

/** 登记之后要不要再走设置那一步：填了档案或应用根目录才走（设计 06a「页面」）。 */
export const wantsSettings = (
  state: Pick<ServerFormState, "user" | "host" | "port" | "appRoot">,
): boolean => filledCount(state) > 0 || state.appRoot.trim() !== "";

/**
 * 页面上先挡一遍：不合法回出错的那个字段和一句话，能提交回 null。
 * 连接档案要么都留空、要么填全：填了一半，缺的那个框下面说话。
 */
export function serverFormError(
  state: ServerFormState,
): { field: ServerFormField; message: string } | null {
  const name = state.name.trim();
  if (name === "") return { field: "name", message: "请输入服务器名字" };
  if (codepoints(name) > NAME_MAX)
    return { field: "name", message: `名字太长：最多 ${String(NAME_MAX)} 个字。` };
  const avatar = state.avatar.trim();
  if (avatar !== "" && (codepoints(avatar) > AVATAR_MAX || WHITESPACE.test(avatar)))
    return { field: "avatar", message: `头像字最多 ${String(AVATAR_MAX)} 个字，中间不能有空格。` };
  if (baseUrlOf(state.baseUrl) === undefined)
    return {
      field: "baseUrl",
      message: "入口地址要是以 http:// 或 https:// 开头的地址，不带路径、账号和口令。",
    };
  if (codepoints(state.note) > NOTE_MAX)
    return { field: "note", message: `备注太长：最多 ${String(NOTE_MAX)} 个字。` };

  const filled = filledCount(state);
  const incomplete = "连接档案要填全：用户、主机、端口都要填；不连这台就都留空。";
  if (filled > 0 && state.user.trim() === "") return { field: "user", message: incomplete };
  if (filled > 0 && state.host.trim() === "") return { field: "host", message: incomplete };
  if (filled > 0 && state.port.trim() === "") return { field: "port", message: incomplete };
  if (profileFilled(state)) {
    const user = state.user.trim();
    if (user.length > USER_MAX || !USER_PATTERN.test(user))
      return {
        field: "user",
        message: "登录名只许字母、数字、下划线、连字符，首字符是字母或下划线。",
      };
    if (!hostAccepted(state.host.trim()))
      return { field: "host", message: "主机是主机名或 IP，不带空白、斜杠和 @。" };
    const port = Number(state.port.trim());
    if (!Number.isInteger(port) || port < PORT_MIN || port > PORT_MAX)
      return {
        field: "port",
        message: `端口是 ${String(PORT_MIN)} 到 ${String(PORT_MAX)} 的整数。`,
      };
  }
  if (!appRootAccepted(state.appRoot.trim()))
    return { field: "appRoot", message: "应用根目录是服务器上的绝对路径，以 / 开头。" };
  return null;
}

/** 登记的请求体：名字必带；入口地址、头像字去掉首尾空白，空着就不带这个键（服务器存的是规范形式）。 */
export function createBody(state: ServerFormState): CreateServerBody {
  const baseUrl = baseUrlOf(state.baseUrl) ?? "";
  const avatar = state.avatar.trim();
  return {
    name: state.name.trim(),
    ...(baseUrl === "" ? {} : { baseUrl }),
    ...(avatar === "" ? {} : { avatar }),
    ...(state.note === "" ? {} : { note: state.note }),
  };
}

/**
 * 改的请求体：只带变了的那几样（规格 RL-17：没带的键保持原值），一样都没变回 undefined，这一步就不发。
 * 入口地址按规范形式比：写法不同、意思是同一个，不算变了。
 */
export function updateBody(
  server: Pick<Server, "name" | "baseUrl" | "avatar" | "note">,
  state: ServerFormState,
): UpdateServerBody | undefined {
  const body: UpdateServerBody = {};
  const name = state.name.trim();
  const baseUrl = baseUrlOf(state.baseUrl) ?? "";
  const avatar = state.avatar.trim();
  if (name !== server.name) body.name = name;
  if (baseUrl !== server.baseUrl) body.baseUrl = baseUrl;
  if (avatar !== server.avatar) body.avatar = avatar;
  if (state.note !== server.note) body.note = state.note;
  return Object.keys(body).length === 0 ? undefined : body;
}

/** 设置的请求体：整体替换，两个键都必须带。清掉档案是 null，清掉应用根目录是空串（规格 RL-17）。 */
export function settingsBody(state: ServerFormState): SetSettingsBody {
  return {
    connection: profileFilled(state)
      ? {
          user: state.user.trim(),
          host: state.host.trim(),
          port: Number(state.port.trim()),
        }
      : null,
    appRoot: state.appRoot.trim(),
  };
}

/** 保存要走的三种请求：登记、改四样、换设置。两步都是页面发的，后端不替页面拼。 */
export type SaveStep = "create" | "patch" | "settings";

/**
 * 这一次点保存要发哪几步、按什么次序（设计 06a「页面」）。
 * - 登记：先 POST；填了档案或应用根目录再 PUT 设置。登记那一步已经成了、设置没存上（对话框没关），
 *   再点保存只重发设置那一步，不重复登记。
 * - 编辑：四样里有变才发 PATCH；设置总是整体替换，所以总是在最后一步。
 */
export function saveSteps(
  input:
    | { mode: "create"; state: ServerFormState; createdId: string }
    | {
        mode: "edit";
        state: ServerFormState;
        server: Pick<Server, "name" | "baseUrl" | "avatar" | "note">;
      },
): SaveStep[] {
  if (input.mode === "create") {
    if (input.createdId !== "") return ["settings"];
    return wantsSettings(input.state) ? ["create", "settings"] : ["create"];
  }
  if (updateBody(input.server, input.state) === undefined) return ["settings"];
  return ["patch", "settings"];
}
