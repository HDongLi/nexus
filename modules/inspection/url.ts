/**
 * 模型层地址的校验与规范化（规格 IN-02，同 RL-12 和 parsePublicOrigin 的口径；设计 12「rules.ts」里的「地址」那两样，2026-12-03 T-0095）。
 * 单独成叶子文件只因为不成环：schemas.ts 为了请求体的校验要它，rules.ts 为了「真变了」比规范形式也要它，而 rules.ts
 * 还要借 schemas.ts 的类型。纯函数，不依赖本模块的任何别的文件。
 */

export const URL_RULE = "地址要是 http 或 https 开头的完整地址，不带账号口令、查询串和 #";
export const URL_TOO_LONG = "地址太长了";

/** 码点数（一个四字节字符算一个）。 */
export const codepoints = (text: string): number => [...text].length;

/**
 * 地址合不合规矩：空串不归这里管（是「没配」，收下）。合法回 undefined，否则回一句人话。
 * 路径前缀可以有：地址是基址，探活和问答的路径拼在它后面。
 */
export function modelUrlProblem(value: string, maxCodepoints: number): string | undefined {
  if (codepoints(value) > maxCodepoints) return URL_TOO_LONG;
  if (!/^https?:\/\//i.test(value) || /[\s\p{Cc}]/u.test(value)) return URL_RULE;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return URL_RULE;
  }
  if (url.username !== "" || url.password !== "") return URL_RULE;
  if (url.hostname === "") return URL_RULE;
  if (url.search !== "" || url.hash !== "") return URL_RULE;
  return undefined;
}

/** 规范形式：主机小写、去默认端口、去末尾的斜杠（URL 自己做前两样）。调用前先过 modelUrlProblem。 */
export function normalizeModelUrl(value: string): string {
  const url = new URL(value);
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
}
