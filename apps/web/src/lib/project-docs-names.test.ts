import { describe, expect, it } from "vitest";
import {
  codePointLength,
  NAME_MAX_CODE_POINTS,
  numberedName,
  splitExtension,
  UNIQUE_MAX,
  uniqueNameCandidates,
} from "./project-docs-names.ts";

/**
 * 候选名字的规则（规格 PD-09）：样本照设计 10「三个纯函数」那张表里 uniqueNameCandidates 的一行，
 * 和服务器 modules/project-docs/rules.ts 的表是同一批——两边各一份实现，样本对得上才算同一条规则。
 */
describe("撞名后的候选名字（规格 PD-09）", () => {
  it.each([
    ["报.pdf", "报", ".pdf"],
    ["说明", "说明", ""],
    [".env", ".env", ""],
    ["归档.tar.gz", "归档.tar", ".gz"],
    ["结尾是点.", "结尾是点", "."],
  ])("splitExtension(%j) = %j + %j", (name, stem, extension) => {
    expect(splitExtension(name)).toEqual({ stem, extension });
  });

  it.each([
    ["报.pdf", 1, "报 (1).pdf"],
    ["报 (1).pdf", 2, "报 (1) (2).pdf"],
    ["说明", 3, "说明 (3)"],
    [".env", 1, ".env (1)"],
    ["a.b.c", 12, "a.b (12).c"],
  ])("numberedName(%j, %i) = %j", (name, n, expected) => {
    expect(numberedName(name, n)).toBe(expected);
  });

  it("从「 (1)」起到「 (999)」，一共 999 个", () => {
    const candidates = uniqueNameCandidates("报.pdf");
    expect(candidates).toHaveLength(UNIQUE_MAX);
    expect(candidates[0]).toBe("报 (1).pdf");
    expect(candidates[UNIQUE_MAX - 1]).toBe("报 (999).pdf");
  });

  it("没有扩展名的说明是「说明 (1)」；点在第一个字符的 .env 是「.env (1)」", () => {
    expect(uniqueNameCandidates("说明")[0]).toBe("说明 (1)");
    expect(uniqueNameCandidates(".env")[0]).toBe(".env (1)");
  });

  it("主名太长：加完超过 255 个码点的候选不列", () => {
    const long = "字".repeat(250);
    const candidates = uniqueNameCandidates(long);
    // 250 个字加「 (99)」正好 255，加「 (100)」就超了：只列 1 到 99。
    expect(candidates).toHaveLength(99);
    for (const candidate of candidates) {
      expect(codePointLength(candidate)).toBeLessThanOrEqual(NAME_MAX_CODE_POINTS);
    }
    expect(candidates[candidates.length - 1]).toBe(`${"字".repeat(250)} (99)`);
    // 252 个字连「 (1)」都放不下：一个也不列，调用方按 409 处理。
    expect(uniqueNameCandidates("字".repeat(252))).toEqual([]);
  });

  it("刚好放得下「 (999)」的主名照常列满 999 个", () => {
    const name = "字".repeat(NAME_MAX_CODE_POINTS - " (999)".length);
    expect(uniqueNameCandidates(name)).toHaveLength(UNIQUE_MAX);
  });

  it("一个四字节字符算一个码点", () => {
    expect(codePointLength("😀a")).toBe(2);
  });
});
