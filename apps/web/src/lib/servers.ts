import type { paths } from "@nexus/api-client";
import { formatLocalTime } from "./time.ts";

type ListOk = NonNullable<
  paths["/api/v1/servers"]["get"]["responses"][200]
>["content"]["application/json"];
type SettingsOk = NonNullable<
  paths["/api/v1/servers/{serverId}/settings"]["get"]["responses"][200]
>["content"]["application/json"];
type VerifyOk = NonNullable<
  paths["/api/v1/servers/{serverId}/verify"]["post"]["responses"][200]
>["content"]["application/json"];

/**
 * 服务器页的展示逻辑（设计 06a「页面」，2026-11-30 T-0050）：形状全部来自生成的契约（规格 RL-64），
 * 这里不手写接口路径和类型。纯函数都在这个文件里，单元测试也在这里；取数的钩子在页面和卡里。
 */

/** 一条服务器记录：恰好十个键（规格 RL-10；2026-11-30 勘误后加了 lastReachableAt）。里面没有连接档案和应用根目录。 */
export type Server = NonNullable<ListOk>["servers"][number];

/** 服务器清单接口的成功回体：按名字升序。 */
export type ServerList = NonNullable<ListOk>;

/** 连接设置：恰好两个键。只有管理员的两条路由上出现（规格 RL-06）。 */
export type ServerSettings = NonNullable<SettingsOk>["settings"];

/** 连接档案：恰好三样，不带任何秘密（规格 RL-13）。 */
export type ServerConnection = Exclude<ServerSettings["connection"], null>;

/** 验证连接的成功体：二选一——通时恰有 latencyMs，不通时恰有 reason。 */
export type VerifyResult = NonNullable<VerifyOk>;

export type CreateServerBody = NonNullable<
  paths["/api/v1/servers"]["post"]["requestBody"]
>["content"]["application/json"];
export type UpdateServerBody = NonNullable<
  paths["/api/v1/servers/{serverId}"]["patch"]["requestBody"]
>["content"]["application/json"];
export type SetSettingsBody = NonNullable<
  paths["/api/v1/servers/{serverId}/settings"]["put"]["requestBody"]
>["content"]["application/json"];

/** 清单的缓存键：服务器页 5 秒一轮；用户组页的「可见的服务器」也读它（不轮询）。 */
export const serversListKey: string[] = ["servers", "list"];

/** 一台的连接设置的缓存键：管理员编辑时取那台的设置，一次（设计 06a「页面」）。 */
export const settingsKey = (serverId: string): string[] => ["servers", "settings", serverId];

/** 头像字空就回落成名字的第一个字（设计 06a「页面」）。按码点取：一个四字节字符算一个字。 */
export function serverLetter(server: Pick<Server, "name" | "avatar">): string {
  if (server.avatar !== "") return server.avatar;
  return Array.from(server.name)[0] ?? "?";
}

/** 验活徽章的样子：色和词。圆点不是唯一的提示，词说清楚（ui-kit StatusBadge 的约定）。 */
export interface ReachabilityInfo {
  tone: "ok" | "fail" | "neutral";
  label: string;
}

/**
 * 验活徽章的三种样子（规格 RL-65、设计 06a「页面」）：通是绿点「连得上」；连不上是红点「连不上 · 上次连得上 X」，
 * 从没连得上过就不带后半句（那个时刻是 lastReachableAt）；没探过是灰点「还没验证过」。
 * settings 是管理员那张卡里取到的连接设置：取到了、而且这台确实没配档案，才说得出「没配置」——
 * 没配档案的不探，停在 unknown（规格 RL-21）。没取到（非管理员的卡、还在取、取失败）就不下这个结论。
 */
export function reachabilityInfo(
  server: Pick<Server, "reachability" | "lastReachableAt">,
  settings: ServerSettings | undefined,
): ReachabilityInfo {
  switch (server.reachability) {
    case "ok":
      return { tone: "ok", label: "连得上" };
    case "unreachable":
      return server.lastReachableAt === ""
        ? { tone: "fail", label: "连不上" }
        : { tone: "fail", label: `连不上 · 上次连得上 ${formatLocalTime(server.lastReachableAt)}` };
    case "unknown":
      return {
        tone: "neutral",
        label: settings !== undefined && settings.connection === null ? "没配置" : "还没验证过",
      };
  }
}

/** 卡内结果条的样子：验证连接的结果（通是一句成功提示，不通是服务器那句原因）。 */
export interface VerifyNote {
  tone: "success" | "error";
  title: string;
  detail: string;
}

/**
 * 验证连接的结果翻成结果条（规格 RL-20）：通是一句成功提示，带用了多少毫秒；不通是 `reason` 那句——
 * 它是平台写的人话，页面照转述，不改写也不补充（认不过钥匙、主机解析不出、连不上各是一句，排障的人一眼分得清该找谁）。
 */
export function verifyInfo(result: VerifyResult): VerifyNote {
  if (result.ok)
    return {
      tone: "success",
      title: "连接正常",
      detail: `连得上，用了 ${String(result.latencyMs)} 毫秒。`,
    };
  return { tone: "error", title: "连接不通", detail: result.reason };
}

/** 移除的第一下之后卡内常显的那句（规格 RL-67；2026-11-30 审查 D-07、T-0053）：后果不能只在悬停标题里。 */
export const REMOVE_HINT = "这台服务器上还有工程绑着时移除会被拒绝：先把工程移出这台";
/** 页面知道这台上确实有绑定（绑定清单到了、里面有它的）：说成肯定的那一句。 */
export const REMOVE_HINT_BOUND = "这台服务器上还有工程绑着，移除会被拒绝：先把工程移出这台";

/**
 * 移除服务器第一下之后卡内常显哪一句：页面知道这台上有绑定时说肯定的那句，不知道（清单还没到、取失败）时说条件句。
 * hasBindings 是 undefined 就不下结论。
 */
export function removeHint(hasBindings: boolean | undefined): string {
  return hasBindings === true ? REMOVE_HINT_BOUND : REMOVE_HINT;
}

/**
 * 清单缓存里放进一条：已有的原位换掉，新的按不分大小写的名字插进去。
 * 只是提交成功到下一次重取之间的过渡：真实的次序靠紧跟着的重取（服务器按 lower(name) 排，规格 RL-01；
 * 数据库的排序规则页面这边复现不了，所以不在这里追求完全一致）。
 */
export function upsertServer(servers: readonly Server[], server: Server): Server[] {
  const rest = servers.filter((item) => item.id !== server.id);
  const key = server.name.toLowerCase();
  const index = rest.findIndex((item) => item.name.toLowerCase() > key);
  return index === -1 ? [...rest, server] : [...rest.slice(0, index), server, ...rest.slice(index)];
}
