import type { paths } from "@nexus/api-client";

type ListOk = NonNullable<
  paths["/api/v1/access-tokens"]["get"]["responses"][200]
>["content"]["application/json"];
type CreatedOk = NonNullable<
  paths["/api/v1/access-tokens"]["post"]["responses"][201]
>["content"]["application/json"];

/**
 * 克隆与推送在页面上要用的形状和纯函数（设计 07「页面」，规格 GA-25 到 GA-34，2026-12-03 T-0075）。
 * 形状全部来自生成的契约（铁律 2），这里不手写接口路径和类型；发请求在组件里。
 */

/** 一条访问令牌：恰好四个键（规格 GA-29），清单和吊销的回体里都没有原文。 */
export type AccessToken = NonNullable<ListOk>["accessTokens"][number];

/** 清单接口的成功回体：只有自己的，新的在前（规格 GA-30）。 */
export type AccessTokenList = NonNullable<ListOk>;

/**
 * 建令牌那一次的回体：令牌加原文。原文只在这一个响应里出现一次（规格 GA-29）——
 * 它只许进组件的本地状态给人看一次，永远不进查询缓存、不进本地存储（设计 07「页面」）。
 */
export type CreatedToken = NonNullable<CreatedOk>;

/** 清单的缓存键。带原文的那次回体不走缓存，这里存的全是清单。 */
export const accessTokensKey: string[] = ["access-tokens"];

/** 名字规则那句，给人看的（同服务器 identity 模块 names.ts 的那一句；页面不抄第二遍规则去判）。 */
export const TOKEN_NAME_RULE = "名字要有一个字以上、64 个字符以下，不能有控制字符。";

/** 存出去的是去掉首尾空白之后的值（规格 GA-27）。 */
export function normalizeTokenName(raw: string): string {
  return raw.trim();
}

/**
 * 页面只拦明显的：去掉首尾空白后是空的。其余（太长、含控制字符）交给服务器判，
 * 它回的 400 照原话显示（设计 07「页面」：失败翻译不加码）。
 */
export function tokenNameProblem(raw: string): string | undefined {
  return normalizeTokenName(raw) === "" ? "请给令牌起个名字" : undefined;
}

/**
 * 克隆地址：页面自己的源加 `/git/<短名>.git`（规格 GA-01、GA-34）。
 * 同源部署下页面的源就是平台地址（规格 I-37、任务书 §3.4），所以由页面拼，不给 Project 加键
 * （它的键数是规格定的）。开发时页面的源是页面服务器，vite 的代理表把 /git 转给后端。
 */
export function cloneUrl(origin: string, slug: string): string {
  return `${origin.replace(/\/+$/, "")}/git/${slug}.git`;
}

/** 清单缓存里接上一条新的：接在最前面（清单新的在前）。只是提交成功到下一次重取之间的过渡。 */
export function prependToken(tokens: readonly AccessToken[], next: AccessToken): AccessToken[] {
  const rest = tokens.filter((item) => item.id !== next.id);
  return [next, ...rest];
}

/** 清单缓存里摘掉一条（吊销成了）。编号不在清单里就什么都不变。 */
export function withoutToken(tokens: readonly AccessToken[], id: string): AccessToken[] {
  return tokens.filter((item) => item.id !== id);
}
