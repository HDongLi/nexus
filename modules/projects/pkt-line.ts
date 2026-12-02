/**
 * 推送请求开头的 pkt-line（设计 07「推送事件」：目标引用从哪来，2026-12-02）。纯函数，不碰库。
 *
 * pkt-line：四位的十六进制长度（把这四位自己数进去）加内容；`0000` 是 flush。
 * 推送请求（`git-receive-pack` 的请求体）开头是命令表：每条命令 `<旧值> <新值> <引用名>`，
 * 第一条另带 NUL 分隔的能力表，命令以 `0000` 收尾，之后才是打包数据。
 * 这里只读命令表；读不出一个完整的命令表（签名推送、浅推送、截断）就回 undefined，事件不带引用清单。
 */

/** 一条命令：把 `ref` 从 `before` 改成 `after`。四十位十六进制，删除是四十个 0。 */
export interface PushCommand {
  before: string;
  after: string;
  ref: string;
}

/** 至多读这么多条：再多的不是人推的。 */
export const MAX_PUSH_COMMANDS = 1000;

const LENGTH = /^[0-9a-f]{4}$/u;
const COMMAND = /^([0-9a-f]{40}) ([0-9a-f]{40}) ([^\s\0]+)(?:\0[^\0]*)?$/u;
const decoder = new TextDecoder();

/** 编码一条 pkt-line（测试和文档用）。内容按字节算长度，超过 65535 的写不进去。 */
export function pktLine(payload: string): string {
  const length = new TextEncoder().encode(payload).length + 4;
  if (length > 0xffff) throw new Error("pkt-line 太长");
  return length.toString(16).padStart(4, "0") + payload;
}

/** 把命令表拼回 pkt-line，`0000` 收尾（测试用）。 */
export function pushCommandLines(commands: readonly PushCommand[]): string {
  return commands.map((c) => pktLine(`${c.before} ${c.after} ${c.ref}`)).join("") + "0000";
}

/**
 * 从请求体的开头读出命令表：读到 `0000` 为止。读不出一个完整的命令表回 undefined：
 * 没读到 flush（开头 64 KiB 里没有，或者根本不是推送请求）、长度不是十六进制、内容不是命令的形状。
 */
export function parsePushCommands(bytes: Uint8Array): PushCommand[] | undefined {
  const commands: PushCommand[] = [];
  let offset = 0;
  while (offset + 4 <= bytes.length) {
    const lengthText = decoder.decode(bytes.subarray(offset, offset + 4));
    if (!LENGTH.test(lengthText)) return undefined;
    const length = Number.parseInt(lengthText, 16);
    // flush：命令表到此为止，之后是打包数据，不再读。
    if (length === 0) return commands;
    if (length < 4 || offset + length > bytes.length) return undefined;
    if (commands.length >= MAX_PUSH_COMMANDS) return commands;
    const payload = decoder.decode(bytes.subarray(offset + 4, offset + length));
    const matched = COMMAND.exec(payload);
    if (matched === null) return undefined;
    commands.push({ before: matched[1] ?? "", after: matched[2] ?? "", ref: matched[3] ?? "" });
    offset += length;
  }
  return undefined;
}
