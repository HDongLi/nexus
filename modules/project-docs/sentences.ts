/**
 * 人话句子（设计 10「人话句子」，2026-12-03 T-0091）。纯函数，这是失败体 `message` 的唯一出处。
 * 每一句都是常量，或只带数字、相对路径的最后一段：**Node 文件系统报错的原文永不进回应**——它的原文里带着绝对路径
 * （规格 PD-04）。原文连同请求号写日志（shared.ts 的 report），回应里只有这里的人话。
 */

export const sentences = {
  /** 看不见和不存在同一句（规格 PD-03：去掉请求号后逐字相等）。 */
  projectNotFound: "没有这个工程",
  /** 路径合规则但盘上没有（含工程目录还没建出来时的列目录）。 */
  entryNotFound: "没有这个文件或文件夹",
  pathInvalid: {
    /** 2026-12-03 审查 D-01 起：任一段含控制字符也是路径不对（原先只有名字的规则拦）。 */
    relative: "路径不对：要用 / 分隔的相对路径，不能以 / 开头，不能含空段、.、.. 和控制字符",
    /** 2026-12-03 勘误：多拒文件系统的保留字符（: < > " | ? *）。 */
    name: "名字不对：不能是空的，不能含斜杠、控制字符和文件系统的保留字符（冒号、小于号、大于号、双引号、竖线、问号、星号），至多 255 个字符",
    /** 该是文件夹的那一段是文件。 */
    notFolder: "这一段该是文件夹的地方是文件",
    notFile: "这是一个文件夹，不是文件",
    isFile: "这是一个文件，不是文件夹",
    /** 列目录、搜索之外的用途给了空路径（删除、读、下载、上传）。 */
    root: "文档根不是文件或文件夹，换一个路径",
    intoOwnSubtree: "不能把文件夹移进它自己里面",
    outside: "这个位置不在工程的文档目录里",
  },
  conflict: "已经有同名的了",
  namesExhausted: "从 1 到 999 的名字都占着了，换个名字",
  notText: "这个文件不是 UTF-8 的文本",
  uploadNotFound: "这次上传已经结束，重新开传",
  bodyIncomplete: "请求体没有发完",
  /** 没接住的异常由应用层回固定文案；模块自己接住的文件系统报错回这一句（同应用层的那一句）。 */
  internal: "服务器内部错误。带上请求号找管理员看日志",
  offsetMismatch: (size: number): string => `盘上已经有 ${String(size)} 字节，从那里接着传`,
  sizeMismatch: (size: number, declared: number): string =>
    `盘上 ${String(size)} 字节，申报 ${String(declared)} 字节`,
  tooLarge: (limitBytes: number): string => `超过了上限 ${String(limitBytes)} 字节`,
} as const;

/** 上传记录上平台写的几句原因（规格 PD-13、PD-20、PD-21、PD-39；集成测试逐字对表）。调用者自己在放弃时给的话不算。 */
export const uploadReasons = {
  superseded: "被新上传取代",
  idle: "长时间没有动静",
  clientAbandoned: "客户端放弃",
  sizeMismatch: sentences.sizeMismatch,
} as const;

/** 文件系统报错归的族（设计 10「人话句子」的归族表）。 */
export type FsFamily = "missing" | "exists" | "not_dir" | "too_long" | "other";

/**
 * 文件系统的报错归族：找不到 → 404 not_found；已存在 → 409；那一段是另一种东西 → 400；
 * 名字太长（ENAMETOOLONG：255 个码点的中文名在按字节数算的文件系统上放不下）和 EINVAL → 400，2026-12-03 实现时定：
 * 这是名字的问题不是服务器的错，回 500 会让人以为平台坏了；其余 → 500，原文连同请求号写日志。
 * drizzle 之类的包装不看：Node 的文件系统报错把码放在自己的 code 上，这里不沿 cause 链找。
 */
export function fsFamily(err: unknown): FsFamily {
  const code = (err as { code?: unknown } | null)?.code;
  switch (code) {
    case "ENOENT":
      return "missing";
    case "EEXIST":
    case "ENOTEMPTY":
      return "exists";
    case "ENOTDIR":
      return "not_dir";
    case "ENAMETOOLONG":
    case "EINVAL":
      return "too_long";
    default:
      return "other";
  }
}
