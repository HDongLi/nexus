import { describe, expect, it } from "vitest";
import { pktLine, parsePushCommands, pushCommandLines } from "./pkt-line.ts";

/**
 * 推送请求开头几行（pkt-line）的解析（设计 07「推送事件」：目标引用从哪来，2026-12-02）。表驱动，不碰库。
 */

const encoder = new TextEncoder();
const OLD = "a".repeat(40);
const NEXT = "b".repeat(40);
const ZERO = "0".repeat(40);
const MAIN = "refs/heads/main";

function command(old: string, next: string, ref: string): string {
  return `${old} ${next} ${ref}`;
}

describe("pkt-line 的编码（测试用）", () => {
  it("四位的十六进制长度把内容连同这四位一起数进去；0000 是 flush", () => {
    expect(pktLine("AB")).toBe("0006AB");
    expect(pktLine("")).toBe("0004");
    // 四位十六进制最大 ffff = 65535：内容至多 65531 个字节
    expect(pktLine("x".repeat(65531))).toBe(`ffff${"x".repeat(65531)}`);
    expect(() => pktLine("x".repeat(65532))).toThrow(/太长/u);
  });
});

describe("命令表的解析", () => {
  it("一条、多条、带能力表（第一条的引用名后面跟 NUL 和能力表）", () => {
    const one = encoder.encode(pktLine(command(OLD, NEXT, MAIN)) + "0000" + "PACK");
    expect(parsePushCommands(one)).toEqual([{ before: OLD, after: NEXT, ref: MAIN }]);

    const caps = `${command(OLD, NEXT, MAIN)}\0report-status side-band-64k agent=git/2.52`;
    const two = encoder.encode(
      pktLine(caps) + pktLine(command(ZERO, NEXT, "refs/heads/feat")) + "0000",
    );
    expect(parsePushCommands(two)).toEqual([
      { before: OLD, after: NEXT, ref: MAIN },
      { before: ZERO, after: NEXT, ref: "refs/heads/feat" },
    ]);
  });

  it("0000 之后不再读：打包数据里有像命令的字节也不算", () => {
    const data = encoder.encode(
      pktLine(command(OLD, NEXT, MAIN)) +
        "0000" +
        "PACK\0\0\0\0" +
        command(ZERO, NEXT, "refs/heads/nope"),
    );
    expect(parsePushCommands(data)).toEqual([{ before: OLD, after: NEXT, ref: MAIN }]);
  });

  it("至多 1000 条：第 1001 条起不再读", () => {
    const lines = [];
    for (let i = 0; i < 1005; i++)
      lines.push(pktLine(command(OLD, NEXT, `refs/heads/b${String(i)}`)));
    const parsed = parsePushCommands(encoder.encode(lines.join("") + "0000"));
    expect(parsed).toHaveLength(1000);
    expect(parsed?.[999]?.ref).toBe("refs/heads/b999");
  });

  it("读不出一个完整的命令表就回 undefined：截断、没有 flush、签名推送、不认识的形状", () => {
    const truncated = encoder.encode(pktLine(command(OLD, NEXT, MAIN)).slice(0, 20));
    expect(parsePushCommands(truncated)).toBeUndefined();
    expect(parsePushCommands(encoder.encode(pktLine(command(OLD, NEXT, MAIN))))).toBeUndefined();
    // 签名推送：第一行是 push-cert，后面才是命令，这里不认
    const signed = encoder.encode(
      pktLine(`push-cert\0caps`) + pktLine(command(OLD, NEXT, MAIN)) + "0000",
    );
    expect(parsePushCommands(signed)).toBeUndefined();
    // 浅推送（shallow）同理
    const shallow = encoder.encode(
      pktLine(`shallow ${OLD}`) + pktLine(command(OLD, NEXT, MAIN)) + "0000",
    );
    expect(parsePushCommands(shallow)).toBeUndefined();
    // 长度不是十六进制、长度小于 4
    expect(parsePushCommands(encoder.encode("zzzz" + command(OLD, NEXT, MAIN)))).toBeUndefined();
    expect(parsePushCommands(encoder.encode("0003" + command(OLD, NEXT, MAIN)))).toBeUndefined();
    // 提交号不是四十位十六进制
    expect(
      parsePushCommands(encoder.encode(pktLine("abc def refs/heads/main") + "0000")),
    ).toBeUndefined();
    expect(
      parsePushCommands(
        encoder.encode(pktLine(`${OLD.slice(1)} ${NEXT} refs/heads/main`) + "0000"),
      ),
    ).toBeUndefined();
    expect(parsePushCommands(new Uint8Array())).toBeUndefined();
  });

  it("pushCommandLines：把命令表原样拼回 pkt-line，flush 收尾（给测试和文档用）", () => {
    const lines = pushCommandLines([{ before: OLD, after: NEXT, ref: MAIN }]);
    expect(lines).toBe(pktLine(command(OLD, NEXT, MAIN)) + "0000");
    expect(parsePushCommands(encoder.encode(lines))).toEqual([
      { before: OLD, after: NEXT, ref: MAIN },
    ]);
  });
});
