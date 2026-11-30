import { describe, expect, it } from "vitest";
import {
  APP_ROOT_MAX,
  AVATAR_MAX,
  NAME_MAX,
  NOTE_MAX,
  appRootOf,
  avatarAccepted,
  baseUrlOf,
  connectionHostAccepted,
  connectionUserAccepted,
  nameAccepted,
  normalizeName,
  noteAccepted,
  portAccepted,
} from "./rules.ts";

/**
 * 规则的表驱动（规格 RL-11、RL-12、RL-13；设计 06a「契约」的规则表）。不碰数据库。
 * 长度都按码点数：一个四字节字符算一个。
 */

describe("名字（规格 RL-11）", () => {
  it("上限常量是设计给的缺省值：名字 64、头像字 2、备注 2000、应用根目录 1024", () => {
    expect([NAME_MAX, AVATAR_MAX, NOTE_MAX, APP_ROOT_MAX]).toEqual([64, 2, 2000, 1024]);
  });

  it.each([
    ["一个汉字", true],
    ["a".repeat(64), true],
    ["😀".repeat(64), true],
    ["  prod-a  ", true],
    ["Prod-A", true],
    ["", false],
    ["   ", false],
    ["a".repeat(65), false],
    ["😀".repeat(65), false],
    ["a\nb", false],
    ["a\u0000b", false],
    ["a\u007fb", false],
  ])("%j 收不收：%s", (raw, accepted) => {
    expect(nameAccepted(raw), raw).toBe(accepted);
  });

  it("存的是去掉首尾空白后的值，大小写按原样", () => {
    expect(normalizeName("  prod-a  ")).toBe("prod-a");
    expect(normalizeName("Prod-A")).toBe("Prod-A");
  });
});

describe("入口地址（规格 RL-12）", () => {
  it.each([
    ["https://a.example.com", "https://a.example.com"],
    ["http://10.0.0.1:8080", "http://10.0.0.1:8080"],
    ["https://A.Example.COM:443/", "https://a.example.com"],
    ["http://example.com:80", "http://example.com"],
    ["https://[::1]:8443", "https://[::1]:8443"],
    ["", ""],
    ["   ", ""],
  ])("%j 收下并回规范形式：%s", (raw, normalized) => {
    expect(baseUrlOf(raw), raw).toBe(normalized);
  });

  it.each([
    "ftp://a.example.com",
    "https://a.example.com/x",
    "https://u:p@a.example.com",
    "a.example.com",
    "https://a.example.com?x=1",
    "https://a.example.com#top",
    "file:///etc/passwd",
    "//a.example.com",
    "https://",
  ])("%j 不收", (raw) => {
    expect(baseUrlOf(raw), raw).toBeUndefined();
  });
});

describe("头像字与备注（设计 06a「契约」）", () => {
  it.each([
    ["", true],
    ["A", true],
    ["AB", true],
    ["😀😀", true],
    [" A ", true],
    ["ABC", false],
    ["A B", false],
    ["A\nB", false],
    ["😀😀😀", false],
  ])("头像字 %j 收不收：%s", (raw, accepted) => {
    expect(avatarAccepted(raw), raw).toBe(accepted);
  });

  it.each([
    ["", true],
    ["一句话", true],
    ["第一行\n第二行\t缩进", true],
    ["a".repeat(2000), true],
    ["a".repeat(2001), false],
    ["a\u0000b", false],
    ["a\rb", false],
  ])("备注 %j 收不收：%s", (raw, accepted) => {
    expect(noteAccepted(raw), raw).toBe(accepted);
  });
});

describe("连接档案（规格 RL-13）", () => {
  it("规格的两组正例：deploy / host-a / 22，deploy / [fe80::1] / 2222", () => {
    expect(
      connectionUserAccepted("deploy") && connectionHostAccepted("host-a") && portAccepted(22),
    ).toBe(true);
    expect(
      connectionUserAccepted("deploy") && connectionHostAccepted("[fe80::1]") && portAccepted(2222),
    ).toBe(true);
  });

  it("规格的反例：用户名带 @、主机带斜杠、端口 0、端口 70000", () => {
    expect(connectionUserAccepted("deploy@prod")).toBe(false);
    expect(connectionHostAccepted("host/name")).toBe(false);
    expect(portAccepted(0)).toBe(false);
    expect(portAccepted(70000)).toBe(false);
  });

  // 2026-11-30 审查 D-03 之后放开点号（规格 RL-13 勘误）：带点号的登录名很常见。首字符规则不动。
  it.each([
    ["deploy", true],
    ["_svc", true],
    ["a-b_c2", true],
    ["svc.deploy", true],
    ["a.b_c-1", true],
    // 连续的点按白名单是收的，有意如此：登录名不是主机名，没有「小节不能为空」的规矩；真有没有这种账号由那台服务器说了算。
    ["deploy..x", true],
    ["u".repeat(64), true],
    ["", false],
    ["u".repeat(65), false],
    ["-leading", false],
    ["9start", false],
    ["-deploy", false],
    [".deploy", false],
    ["deploy@prod", false],
    ["deploy prod", false],
    ["中文", false],
    ["--", false],
  ])("登录名 %j 收不收：%s", (raw, accepted) => {
    expect(connectionUserAccepted(raw), raw).toBe(accepted);
  });

  it.each([
    ["host-a", true],
    ["10.0.0.1", true],
    ["a.example.com", true],
    ["[fe80::1]", true],
    ["[::ffff:10.0.0.1]", true],
    [`a.${"b".repeat(60)}`, true],
    ["", false],
    ["deploy@host", false],
    ["host/name", false],
    ["-lead", false],
    ["trail-", false],
    ["a..b", false],
    [".a", false],
    ["a.", false],
    ["host name", false],
    ["[fe80::1", false],
    ["fe80::1", false],
    ["a".repeat(254), false],
    ["[fe80::1];rm", false],
  ])("主机 %j 收不收：%s", (raw, accepted) => {
    expect(connectionHostAccepted(raw), raw).toBe(accepted);
  });

  it.each([
    [1, true],
    [22, true],
    [65535, true],
    [0, false],
    [65536, false],
    [22.5, false],
    ["22", false],
    [Number.NaN, false],
    [null, false],
    [undefined, false],
  ])("端口 %j 收不收：%s", (value, accepted) => {
    expect(portAccepted(value), String(value)).toBe(accepted);
  });
});

describe("应用根目录（设计 06a「契约」）", () => {
  it.each([
    ["", ""],
    ["/", "/"],
    ["/srv/app", "/srv/app"],
    ["/srv/app/", "/srv/app"],
    ["/opt/my_app-1.0", "/opt/my_app-1.0"],
    [`/${"d".repeat(1023)}`, `/${"d".repeat(1023)}`],
  ])("%j 收下：%s", (raw, normalized) => {
    expect(appRootOf(raw), raw).toBe(normalized);
  });

  it.each([
    "srv/app",
    "/srv/../etc",
    "/srv/..",
    "/srv/a b",
    "/srv/a;b",
    "/srv/$x",
    "/srv//app",
    "/srv/中文",
    `/${"d".repeat(1024)}`,
    "/srv/app?x",
  ])("%j 不收", (raw) => {
    expect(appRootOf(raw), raw).toBeUndefined();
  });
});
