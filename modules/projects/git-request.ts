import { SLUG_PATTERN } from "./slug.ts";

/**
 * Git 端点的「请求形状」（设计 07「Git 的四条端点」，规格 GA-02、GA-03，2026-12-02）。纯函数，不碰库。
 *
 * `/git/` 下只有四条地址：`info/refs`（GET，查询串只有一个参数 service）和两条服务地址（POST）。
 * 方法、路径、查询串三者都对上才是四条之一，其余一律不认（回 undefined，由处理函数回 404）。
 * 这一道必须在平台这一层挡：`git http-backend` 自己会应哑协议的取文件请求（`/HEAD` 回 `ref: refs/heads/main`），
 * 把 `/git/*` 整个交给它就违反 GA-03（2026-12-02 在开发机上试过）。
 * 短名要合 `SLUG_PATTERN`：不合就不去查库，和不存在的短名同一个 404（规格 GA-13）。
 */

export type GitService = "git-upload-pack" | "git-receive-pack";

export type GitRequest =
  | { kind: "info/refs"; slug: string; service: GitService }
  | { kind: "service"; slug: string; service: GitService };

// 短名的式子只有一处（slug.ts）：这里把它的锚点去掉，嵌进路径的式子里。
const SLUG = SLUG_PATTERN.source.replace(/^\^|\$$/g, "");
const PATH = new RegExp(`^/git/(${SLUG})\\.git/(info/refs|git-upload-pack|git-receive-pack)$`);

function isService(value: string): value is GitService {
  return value === "git-upload-pack" || value === "git-receive-pack";
}

/**
 * 匹配一条请求。`path` 是不带查询串的路径，`searchParams` 是解析开的查询串。
 * 查询串按原样比：`service=git%2Dupload%2Dpack` 解开之后值是对的，但交给 http-backend 的是原串，它不认。
 */
export function matchGitRequest(
  method: string,
  path: string,
  searchParams: URLSearchParams,
): GitRequest | undefined {
  const matched = PATH.exec(path);
  if (matched === null) return undefined;
  const slug = matched[1];
  const tail = matched[2];
  if (slug === undefined || tail === undefined) return undefined;
  const verb = method.toUpperCase();
  if (tail === "info/refs") {
    if (verb !== "GET") return undefined;
    const value = searchParams.get("service");
    // 查询串里只有一个参数 service，值是两个之一。没有 service（哑协议的问法）、别的值、多一个参数都不认（GA-03）。
    if (searchParams.size !== 1 || value === null || !isService(value)) return undefined;
    if (searchParams.toString() !== `service=${value}`) return undefined;
    return { kind: "info/refs", slug, service: value };
  }
  // 两条服务地址：只收 POST，查询串必须是空的。
  if (verb !== "POST" || searchParams.toString() !== "") return undefined;
  return { kind: "service", slug, service: tail as GitService };
}
