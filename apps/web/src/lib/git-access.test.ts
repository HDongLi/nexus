import { describe, expect, it } from "vitest";
import {
  cloneUrl,
  normalizeTokenName,
  prependToken,
  tokenNameProblem,
  withoutToken,
  type AccessToken,
} from "./git-access.ts";

const token = (id: string, name: string): AccessToken => ({
  id,
  name,
  createdAt: "2026-12-03T00:00:00.000Z",
  lastUsedAt: null,
});

describe("访问令牌的名字：页面只拦明显的（设计 07「页面」，2026-12-03 T-0075）", () => {
  it("存出去的是去掉首尾空白之后的值（规格 GA-27）", () => {
    expect(normalizeTokenName("  台式机 \t")).toBe("台式机");
  });

  it.each([
    ["", "请给令牌起个名字"],
    ["   ", "请给令牌起个名字"],
    ["\t\n", "请给令牌起个名字"],
    ["台式机", undefined],
    ["  台式机  ", undefined],
    // 太长、含控制字符：页面不判，交给服务器（它的话照原样显示）。
    ["长".repeat(65), undefined],
    ["带\n换行", undefined],
  ] as const)("%j → %s", (raw, expected) => {
    expect(tokenNameProblem(raw)).toBe(expected);
  });
});

describe("克隆地址（规格 GA-01、GA-34）", () => {
  it("页面自己的源加 /git/<短名>.git，末尾没有多余的斜杠", () => {
    expect(cloneUrl("http://127.0.0.1:4261", "demo")).toBe("http://127.0.0.1:4261/git/demo.git");
    expect(cloneUrl("https://platform.example", "a-b_c")).toBe(
      "https://platform.example/git/a-b_c.git",
    );
  });

  it("源末尾带了斜杠也不出两个", () => {
    expect(cloneUrl("http://127.0.0.1:4261/", "demo")).toBe("http://127.0.0.1:4261/git/demo.git");
  });
});

describe("清单缓存的两种过渡（提交成功到重取之间）", () => {
  it("新建的接在最前面（清单新的在前，规格 GA-30）", () => {
    const a = token("a", "甲");
    const b = token("b", "乙");
    expect(prependToken([a], b)).toEqual([b, a]);
    expect(prependToken([], b)).toEqual([b]);
  });

  it("同一条已经在清单里就原位换掉，不重复", () => {
    const a = token("a", "甲");
    const next = token("a", "改名");
    expect(prependToken([a], next)).toEqual([next]);
  });

  it("吊销的从清单里摘掉；不在清单里的编号什么都不变", () => {
    const a = token("a", "甲");
    const b = token("b", "乙");
    expect(withoutToken([a, b], "a")).toEqual([b]);
    expect(withoutToken([a, b], "zzz")).toEqual([a, b]);
  });
});
