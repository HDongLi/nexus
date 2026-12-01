import { describe, expect, it } from "vitest";
import {
  codepoints,
  createSessionRequest,
  createReceiptRequest,
  sendMessageRequest,
  sessionSchema,
  TASK_NAME_PATTERN,
  ENTRY_MAX_CODEPOINTS,
} from "./schemas.ts";
import { truncateForEntry } from "./shared.ts";

/**
 * 名字与长度的规则表（规格 A-11、A-29 的验收）。契约和用例校验的是同一套式子（schemas.ts），
 * 这里把表钉住。
 */

describe("任务名的规则（A-11，表驱动）", () => {
  const cases: ReadonlyArray<{ name: string; ok: boolean }> = [
    { name: "a", ok: true },
    { name: "A".repeat(40), ok: true },
    { name: "fix_login-2", ok: true },
    { name: "", ok: false },
    { name: "A".repeat(41), ok: false },
    { name: "带.点", ok: false },
    { name: "中文", ok: false },
    { name: "a/b", ok: false },
    { name: "空 格", ok: false },
  ];
  for (const { name, ok } of cases) {
    it(`${ok ? "通过" : "不通过"}：${name === "" ? "（空串）" : name.slice(0, 20)}`, () => {
      expect(TASK_NAME_PATTERN.test(name), JSON.stringify(name)).toBe(ok);
    });
  }
});

describe("消息正文的长度（A-29，表驱动）", () => {
  it("一个字、20000 个汉字通过；空串、20001 个字不通过", () => {
    const parse = (text: string) => sendMessageRequest.shape.text.safeParse(text).success;
    expect(parse("一")).toBe(true);
    expect(parse("汉".repeat(20_000))).toBe(true);
    expect(parse("")).toBe(false);
    expect(parse("汉".repeat(20_001))).toBe(false);
    // 四字节字符按码点数：10000 个音符符等于 10000 个码点，过。
    expect(parse("𝄞".repeat(10_000))).toBe(true);
  });
});

describe("码点数与截断（A-35）", () => {
  it("codepoints 按码点数，四字节字符算一个", () => {
    expect(codepoints("𝄞")).toBe(1);
    expect(codepoints("汉字abc")).toBe(5);
  });

  it("超过 32000 只存前 32000 个并打标记；其余条目不打", () => {
    const cut = truncateForEntry("汉".repeat(ENTRY_MAX_CODEPOINTS + 500));
    expect(cut.truncated).toBe(true);
    expect(codepoints(cut.text)).toBe(ENTRY_MAX_CODEPOINTS);
    const kept = truncateForEntry("短文本");
    expect(kept).toEqual({ text: "短文本", truncated: false });
  });
});

describe("Session 的形状（规格「路由与总则」：十四个键）", () => {
  const session = {
    id: "00000000-0000-4000-8000-000000000001",
    projectId: "00000000-0000-4000-8000-000000000002",
    kind: "chat",
    name: "问设计",
    assistant: "fake",
    sandboxId: "",
    status: "stopped",
    working: false,
    createdById: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    lastActivityAt: "2026-12-01T00:00:00.000Z",
    lastSeq: 0,
    lastExit: null,
    archivedAt: "",
  };

  it("恰好十四个键：archivedAt 是 2026-12-01 加的第十四个（A-75）", () => {
    expect(Object.keys(sessionSchema.shape).sort()).toEqual(
      [
        "id",
        "projectId",
        "kind",
        "name",
        "assistant",
        "sandboxId",
        "status",
        "working",
        "createdById",
        "createdAt",
        "lastActivityAt",
        "lastSeq",
        "lastExit",
        "archivedAt",
      ].sort(),
    );
    expect(sessionSchema.safeParse(session).success).toBe(true);
  });

  it("archivedAt：没收起是空串，收起了是带时区的 ISO 时间；别的字符串、null、不带时区都不行", () => {
    const parse = (archivedAt: unknown) =>
      sessionSchema.safeParse({ ...session, archivedAt }).success;
    expect(parse("")).toBe(true);
    expect(parse("2026-12-01T08:30:00.000Z")).toBe(true);
    expect(parse(null)).toBe(false);
    expect(parse("2026-12-01")).toBe(false);
    expect(parse("2026-12-01T08:30:00")).toBe(false);
    expect(parse("刚收起")).toBe(false);
    // 缺这个键不过（契约测试从生成的文档上再钉一遍键集）。
    const without = Object.fromEntries(
      Object.entries(session).filter(([key]) => key !== "archivedAt"),
    );
    expect(sessionSchema.safeParse(without).success).toBe(false);
  });
});

describe("建会话的请求体（A-02 的形状）", () => {
  it("kind 不在两种之内不行；聊天位没名字不行；main 不用名字", () => {
    const chat = { kind: "chat", name: "fix-1" };
    expect(createSessionRequest.safeParse(chat).success).toBe(true);
    expect(createSessionRequest.safeParse({ kind: "sandbox", name: "x" }).success).toBe(false);
    expect(createSessionRequest.safeParse({ kind: "chat" }).success).toBe(false);
    expect(createSessionRequest.safeParse({ kind: "main" }).success).toBe(true);
    // 能选的只有助手编号：cwd、args、env 一律不收（A-02）。
    expect(createSessionRequest.safeParse({ kind: "main", cwd: "/tmp" }).success).toBe(false);
    expect(createSessionRequest.safeParse({ kind: "main", args: ["--yolo"] }).success).toBe(false);
    expect(createSessionRequest.safeParse({ kind: "main", env: { X: "1" } }).success).toBe(false);
    expect(createSessionRequest.safeParse({ ...chat, assistant: "fake" }).success).toBe(true);
  });
});

describe("回执的请求体（A-61 的形状，表驱动）", () => {
  const base = { status: "done", report: "做完了" };
  it("六键之外的键一律不收（sessionId、projectId、from 自报直接 400）", () => {
    expect(createReceiptRequest.safeParse(base).success).toBe(true);
    expect(
      createReceiptRequest.safeParse({ ...base, sessionId: "00000000-0000-4000-8000-000000000001" })
        .success,
    ).toBe(false);
    expect(createReceiptRequest.safeParse({ ...base, from: "agent" }).success).toBe(false);
  });
  it("status 词表外、report 超长或空、asks 只有一个选项、emits 缺 summary、text 超长、audience 词表外，各 400", () => {
    expect(createReceiptRequest.safeParse({ ...base, status: "ok" }).success).toBe(false);
    expect(createReceiptRequest.safeParse({ ...base, report: "" }).success).toBe(false);
    expect(createReceiptRequest.safeParse({ ...base, report: "长".repeat(201) }).success).toBe(
      false,
    );
    expect(
      createReceiptRequest.safeParse({
        ...base,
        asks: [{ title: "怎么走", options: ["只有一条"], key: "k" }],
      }).success,
    ).toBe(false);
    expect(
      createReceiptRequest.safeParse({ ...base, emits: [{ type: "file", object: "a.txt" }] })
        .success,
    ).toBe(false);
    expect(createReceiptRequest.safeParse({ ...base, text: "长".repeat(4001) }).success).toBe(
      false,
    );
    expect(createReceiptRequest.safeParse({ ...base, audience: "manager" }).success).toBe(false);
  });
  it("合规的形状：asks 两项、emits 带 summary、audience 两种都行、text 可省", () => {
    const good = {
      ...base,
      asks: [{ title: "怎么走", options: ["先合入", "先放着"], key: "k" }],
      emits: [{ type: "file", object: "a.txt", summary: "改了一行" }],
      audience: "platform",
    };
    expect(createReceiptRequest.safeParse(good).success).toBe(true);
    expect(createReceiptRequest.safeParse({ ...good, text: "人话全文" }).success).toBe(true);
  });
});
