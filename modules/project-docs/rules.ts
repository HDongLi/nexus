/**
 * 路径墙的三个纯函数（规格 PD-07、PD-08、PD-09；设计 10「文档根与路径墙」，2026-12-03 T-0091）。
 * 只查字面：能不能落到盘上、解析之后还在不在工程目录之内，是文件系统那一层的事（fs-ops.ts，符号链接解析后再比）。
 * 旧系统的教训是伪造的越界路径回了 500（规格 PD-07 的来源）：这里一律回「不通过」，由调用方翻成 400。
 */

export type PathRule = { ok: true; path: string } | { ok: false };
export type NameRule = { ok: true; name: string } | { ok: false };

/** 一个码点算一个：长度都按码点数，一个四字节字符算一个（规格术语表）。 */
export const codePointLength = (value: string): number => [...value].length;

/** 名字至多 255 个码点（规格 PD-08 的初值，写死的规则，不当调参）。 */
export const NAME_MAX_CODE_POINTS = 255;
/** 「 (N)」从 1 试到 999，不再往上找（规格 PD-09）。 */
export const UNIQUE_MAX = 999;
/** 扩展名和序号之间留的余量：候选名字加上「 (999)」也不许过 255 个码点。 */
const UNIQUE_SUFFIX_MAX = " (999)".length;

/** 控制字符：Unicode 的 Cc 类（规格 PD-08；2026-12-03 审查 D-01 起 PD-07 也查，见下）。 */
const CONTROL = /\p{Cc}/u;

/**
 * 文件系统的保留字符（规格 PD-08 的 2026-12-03 勘误，独立审查的观察）：Windows 上冒号会建出备用数据流并留下一个 0 字节的文件，
 * 其余六个在那上面根本建不出来；Linux 上它们合法，可同一份文档两边搬的时候是祸。各平台一律拒，不分平台判。
 */
const RESERVED = /[:<>"|?*]/;

/**
 * 相对路径的规则（PD-07）：反斜杠当 `/`；只去**尾部**的 `/`，以 `/` 开头回绝（设计 10 裁决 7：
 * 规格原写「去掉首尾的」，和同条验收样本 `/a` 不通过相抵）；按 `/` 切开后没有空段、没有 `.`、没有 `..`，
 * 任一段不含控制字符（2026-12-03 审查 D-01 的勘误：原先只有 PD-08 的名字规则拦控制字符，读的路径带着 NUL 一路走到
 * 文件系统那一层，那里抛 ERR_INVALID_ARG_VALUE、翻成 500——伪造的路径该在路径墙这一层回 400，和名字的规则对齐）。
 * 空串不通过：只有列目录、子文件夹两处在调它之前把空串读作文档根。
 */
export function normalizeRelativePath(raw: string): PathRule {
  const path = raw.replaceAll("\\", "/").replace(/\/+$/, "");
  if (path === "" || path.startsWith("/")) return { ok: false };
  for (const segment of path.split("/")) {
    if (segment === "" || segment === "." || segment === ".." || CONTROL.test(segment))
      return { ok: false };
  }
  return { ok: true, path };
}

/**
 * 名字的规则（PD-08）：去掉首尾空白后不是空、不是 `.`、不是 `..`、不含两种斜杠、不含控制字符、不含文件系统的保留字符，
 * 1 到 255 个码点。存下去的是去掉首尾空白之后的值（` x.txt ` 存成 `x.txt`）。
 */
export function normalizeName(raw: string): NameRule {
  const name = raw.trim();
  if (name === "" || name === "." || name === "..") return { ok: false };
  if (name.includes("/") || name.includes("\\") || CONTROL.test(name) || RESERVED.test(name))
    return { ok: false };
  const length = codePointLength(name);
  return length >= 1 && length <= NAME_MAX_CODE_POINTS ? { ok: true, name } : { ok: false };
}

/**
 * 要落到盘上的一个条目（新建目录、新建文件、上传）的路径：整条过 PD-07，最后一段再过 PD-08（规格 PD-08 点名
 * 「相对路径的最后一段」）。中间的段只查 PD-07：它们多半是读出来的，不是人现敲的。
 */
export function normalizeEntryPath(raw: string): PathRule {
  const path = normalizeRelativePath(raw);
  if (!path.ok) return path;
  const cut = path.path.lastIndexOf("/");
  const head = cut < 0 ? "" : `${path.path.slice(0, cut)}/`;
  const name = normalizeName(cut < 0 ? path.path : path.path.slice(cut + 1));
  return name.ok ? { ok: true, path: head + name.name } : { ok: false };
}

/**
 * 撞名后的候选名字（PD-09）：主名加「 (N)」再接原来的扩展名，N 从 1 到 999。
 * 扩展名是最后一个 `.` 之后的段，且那个 `.` 不是第一个字符（`.env` 没有扩展名，候选是 `.env (1)`）。
 * 加完超过 255 个码点的候选不列；候选用尽由调用方回 409。
 */
export function uniqueNameCandidates(name: string): string[] {
  const dot = name.lastIndexOf(".");
  const hasExtension = dot > 0;
  const stem = hasExtension ? name.slice(0, dot) : name;
  const extension = hasExtension ? name.slice(dot) : "";
  if (codePointLength(name) + UNIQUE_SUFFIX_MAX > NAME_MAX_CODE_POINTS) {
    // 主名太长：只列加得上、还不越界的那些。
    const out: string[] = [];
    for (let n = 1; n <= UNIQUE_MAX; n++) {
      const candidate = `${stem} (${String(n)})${extension}`;
      if (codePointLength(candidate) <= NAME_MAX_CODE_POINTS) out.push(candidate);
    }
    return out;
  }
  return Array.from(
    { length: UNIQUE_MAX },
    (_unused, index) => `${stem} (${String(index + 1)})${extension}`,
  );
}
