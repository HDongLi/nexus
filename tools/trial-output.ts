// 试用启动器认 tools/dev.ts 打印的地址（T-0057，2026-11-30）。
// dev.ts 没有出口：它是一个脚本，import 它就等于跑它。所以启动器把它当子进程起，从它的标准输出里认那两行地址，
// 别的照原样转给人看。找端口、同时收两个进程、Ctrl+C 的规矩都还是 dev.ts 的，这里不重写一份。
// 纯函数，单元测试表驱动。

export interface Address {
  kind: "api" | "web";
  url: URL;
}

/**
 * dev.ts 打印的两行（它自己 console.log 的原文）：
 *   `  后端  http://127.0.0.1:4260    （健康探测 /api/v1/system/health）`
 *   `  页面  http://127.0.0.1:4261`
 * 认「后端」「页面」开头跟一个 http(s) 地址的那一行；别的行（后端自己的日志）回 undefined。
 */
export function parseDevLine(line: string): Address | undefined {
  const found = /^\s*(后端|页面)\s+(https?:\/\/\S+)/u.exec(line);
  if (found === null) return undefined;
  const kind = found[1] === "后端" ? "api" : "web";
  const raw = (found[2] ?? "").replace(/[），。]+$/u, "");
  try {
    return { kind, url: new URL(raw) };
  } catch {
    return undefined;
  }
}

/** 两个地址都到齐了才算：页面地址在后端起来之后才打印。 */
export function addressesSoFar(lines: readonly string[]): Partial<Record<"api" | "web", URL>> {
  const found: Partial<Record<"api" | "web", URL>> = {};
  for (const line of lines) {
    const address = parseDevLine(line);
    if (address !== undefined) found[address.kind] = address.url;
  }
  return found;
}

/** 页面地址：只有 web 那一行到了才有。 */
export function pageUrlOf(lines: readonly string[]): string | undefined {
  return addressesSoFar(lines).web?.href;
}

/** 给人看的一句：账号、口令、提醒。只在首次启动、建号成事之后打印一次。 */
export function firstRunSentence(password: string, username: string): string {
  return `第一次用：账号 ${username}，口令 ${password}。只显示这一次，登录后请点侧栏底部的账号按钮，在「修改口令」里换成你自己的。`;
}

/** 窗口里的大字：一个框，里面是页面地址和怎么停。 */
export function banner(pageUrl: string, lines: readonly string[]): string {
  const width = 64;
  const rule = "=".repeat(width);
  const center = (text: string): string => {
    // 中文占两格：按码点粗算宽度，够对齐用。
    const shown = [...text].reduce(
      (sum, ch) => (sum + (ch.codePointAt(0) ?? 0) > 0x2e7f ? 2 : 1),
      0,
    );
    const pad = Math.max(0, Math.floor((width - shown) / 2));
    return `${" ".repeat(pad)}${text}`;
  };
  const body = ["nexus 已经起来了。在浏览器里打开：", "", pageUrl, "", ...lines];
  return `\n${rule}\n${body.map((line) => (line === "" ? "" : center(line))).join("\n")}\n${rule}\n`;
}

/**
 * 打开默认浏览器的一条命令：Windows 是 `cmd /c start "" <地址>`（第一个引号里的空串是窗口标题，少了它地址会被当成标题），
 * macOS 是 `open`，Linux 是 `xdg-open`。打不开不算失败，地址已经在窗口里。
 */
export function browserCommand(
  platform: NodeJS.Platform,
  url: string,
): [command: string, args: string[]] {
  if (platform === "win32") return ["cmd", ["/c", "start", "", url]];
  return platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
}
