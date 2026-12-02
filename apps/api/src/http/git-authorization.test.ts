import { describe, expect, it } from "vitest";
import { secretFromAuthorization } from "./git-authorization.ts";

/**
 * `Authorization` 头的解析（规格 GA-05 到 GA-07，设计 07「Git 闸怎么做」）。纯函数，表驱动。
 * Basic：解开之后按第一个冒号切，冒号之后整段是原文，用户名空着、乱填、填账号名都一样；Bearer：方案后面去掉首尾空白的那一段。
 * 别的方案、Base64 解不开、原文是空串，都当没带凭据。
 */

const SECRET = "nexus_" + "a".repeat(43);
const basic = (username: string, password: string): string =>
  `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;

describe("Authorization 头里取访问令牌的原文", () => {
  it("Basic：用户名空着、乱填、填账号名三种都是原文；冒号之后的整段是原文", () => {
    for (const username of ["", "x", "alice"]) {
      expect(secretFromAuthorization(basic(username, SECRET)), username).toBe(SECRET);
    }
    // 原文里有冒号也不受影响：按第一个冒号切
    expect(secretFromAuthorization(basic("alice", "nexus_a:b:c"))).toBe("nexus_a:b:c");
    // 方案名不分大小写，前后空白不碍事
    expect(
      secretFromAuthorization(`  basic ${Buffer.from(`:${SECRET}`).toString("base64")} `),
    ).toBe(SECRET);
  });

  it("Bearer：取方案后面去掉首尾空白的那一段", () => {
    expect(secretFromAuthorization(`Bearer ${SECRET}`)).toBe(SECRET);
    expect(secretFromAuthorization(`bearer   ${SECRET}  `)).toBe(SECRET);
  });

  it("没带、别的方案、Base64 解不开、原文是空串：都回 undefined", () => {
    expect(secretFromAuthorization(undefined)).toBeUndefined();
    expect(secretFromAuthorization("")).toBeUndefined();
    expect(secretFromAuthorization("Token abc")).toBeUndefined();
    expect(secretFromAuthorization("Basic")).toBeUndefined();
    expect(secretFromAuthorization("Basic !!!!")).toBeUndefined();
    expect(secretFromAuthorization("Basic YWJj")).toBeUndefined(); // "abc"：没有冒号，没有原文
    expect(secretFromAuthorization(basic("alice", ""))).toBeUndefined();
    expect(secretFromAuthorization("Bearer")).toBeUndefined();
    expect(secretFromAuthorization("Bearer   ")).toBeUndefined();
  });
});
