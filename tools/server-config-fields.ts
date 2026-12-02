// 读 server.json 一段里的字段（T-0070 的几个原语，T-0076 抽出来共用，2026-12-02）。
// server-config.ts 校验整份配置用它们；tunnel.forwards 清单的校验也用它们，所以放在一处、谁都不依赖谁。
// 为什么单独一个文件：server-config.ts 加上 forwards 的校验会过 400 行（AGENTS.md 铁律 8：办法是拆，不是调大限额）。
// 依赖只有一个方向：server-config.ts → 这里。ForwardSpec 定义在这里（它是 forwards 一项的形状），server-config.ts 再导出。
// 报错只说哪一项、哪里不对，不回显值：databaseUrl 里带着库的口令，forwards 里的 targetHost 是内网地址。

/**
 * 一条本地转发（ssh -L，T-0076）：在本机回环地址的 listenPort 上监听，经边缘转到边缘回环地址上的
 * targetHost:targetPort。账号、主机、端口、钥匙、指纹文件都用 tunnel 段那一份，所以这里只有三样。
 */
export interface ForwardSpec {
  /** 本机回环地址上监听的端口：只绑 127.0.0.1，不对外。 */
  listenPort: number;
  /** 边缘那一头看过去的目标：边缘回环地址上的一个主机名或地址。不含空白和冒号（-L 的参数靠冒号分段）。 */
  targetHost: string;
  /** 目标的端口。 */
  targetPort: number;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function unknownKeys(
  raw: Record<string, unknown>,
  known: readonly string[],
  where: string,
): string[] {
  return Object.keys(raw)
    .filter((key) => !known.includes(key))
    .map((key) => `${where}不认识的键：${key}（拼错了？多出来的一项不生效，所以干脆不起）`);
}

/** 一段非空的字符串。缺了（必填时）、不是字符串、只剩空白，各说一句，回 undefined。 */
export function text(
  raw: Record<string, unknown>,
  key: string,
  required: boolean,
  problems: string[],
): string | undefined {
  const value = raw[key];
  if (value === undefined) {
    if (required) problems.push(`缺少必填的一项：${key}`);
    return undefined;
  }
  if (typeof value !== "string" || value.trim() === "") {
    problems.push(`${key}：要是一个非空的字符串`);
    return undefined;
  }
  return value;
}

/** 1 到 65535 的整数。小数、字符串、越界都不收：端口号没有「差不多」。 */
export function portNumber(
  raw: Record<string, unknown>,
  key: string,
  required: boolean,
  problems: string[],
): number | undefined {
  const value = raw[key];
  if (value === undefined) {
    if (required) problems.push(`缺少必填的一项：${key}`);
    return undefined;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) {
    problems.push(`${key}：要是 1 到 65535 的整数（JSON 里不加引号）`);
    return undefined;
  }
  return value;
}

const FORWARD_KEYS = ["listenPort", "targetHost", "targetPort"] as const;

/**
 * tunnel.forwards（T-0076）：可省；给了就得是数组，每项 { listenPort, targetHost, targetPort }。
 * 不给就不带这个键（和 tunnel 段可省同一个口径）；空数组原样留着（「知道有这回事、但一条都不开」）。
 * 项从 1 数，报错点名「第几项」；一项里有几处不对一次列全，和整份配置同一个做法。
 * 回 undefined 表示这一段有问题（问题已经 push 进 problems）：整份配置会判不合法，结果不会被用到。
 */
export function validateForwards(
  raw: unknown,
  problems: string[],
): readonly ForwardSpec[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    problems.push("tunnel.forwards：要是一个数组（方括号括起来的那一种）");
    return undefined;
  }
  const forwards: ForwardSpec[] = [];
  const seen = new Map<number, number>();
  let broken = false;
  raw.forEach((item, i) => {
    const at = `tunnel.forwards 第 ${String(i + 1)} 项`;
    if (!isRecord(item)) {
      problems.push(`${at}不是对象`);
      broken = true;
      return;
    }
    // 「不认识的键」那几句自己带着「第几项」，不用再补前缀（unknownKeys 的 where 传整个前缀）。
    const extra = unknownKeys(item, FORWARD_KEYS, at);
    const itemProblems: string[] = [];
    const listenPort = portNumber(item, "listenPort", true, itemProblems);
    const targetHost = text(item, "targetHost", true, itemProblems);
    const targetPort = portNumber(item, "targetPort", true, itemProblems);
    // 目标拼进 -L 的参数，靠冒号分段：夹着冒号 ssh 会把它读成另一段；空白同样认不出来。
    if (targetHost !== undefined && /[\s:]/u.test(targetHost))
      itemProblems.push("targetHost：不能带空白和冒号");
    if (listenPort !== undefined) {
      const clash = seen.get(listenPort);
      if (clash !== undefined)
        itemProblems.push(
          `listenPort 和第 ${String(clash)} 项重复（同一个本机端口只能有一个人听）`,
        );
      else seen.set(listenPort, i + 1);
    }
    if (extra.length > 0 || itemProblems.length > 0) {
      broken = true;
      problems.push(...extra);
      // 子函数报的是「key：哪里不对」，前面补上是哪一项。
      problems.push(...itemProblems.map((line) => `${at}：${line}`));
      return;
    }
    // 走到这里三项都过了各自的校验，所以一定有值。
    if (listenPort === undefined || targetHost === undefined || targetPort === undefined) return;
    forwards.push({ listenPort, targetHost, targetPort });
  });
  return broken ? undefined : forwards;
}
