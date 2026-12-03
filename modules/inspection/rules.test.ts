import { describe, expect, it } from "vitest";
import type { RecentSource } from "./rules.ts";
import {
  DEFAULT_CONFIG,
  TRIGGER_WORDS,
  applyChanges,
  changesOf,
  chatCompletionsUrl,
  confidenceFromReply,
  cutCodepoints,
  flaggedNotice,
  hasTrigger,
  modelUrlProblem,
  modelsUrl,
  normalizeModelUrl,
  parseConfidence,
  readModelsReply,
  runSelftestSamples,
  selftestPassed,
  toRecentRecords,
} from "./rules.ts";
import { LIMITS } from "./schemas.ts";

/**
 * 安检的纯函数（规格 IN-02 的地址表、IN-23 的触发词表、IN-24 的置信度表、IN-11 的真变了、IN-17 的投影、IN-18 的样例表）。
 * 表驱动，不碰数据库。地址用的是假域名和回环地址。
 */

const MAX = LIMITS.urlMaxCodepoints;

describe("地址的校验与规范化（IN-02，同 RL-12 的口径）", () => {
  it("合法的：http、https、带端口、带路径前缀；回 undefined", () => {
    for (const value of [
      "http://127.0.0.1:11434",
      "https://model.example.test",
      "http://model.example.test:8080/api/",
      "http://[::1]:9000/v1",
    ]) {
      expect(modelUrlProblem(value, MAX), value).toBeUndefined();
    }
  });

  it("不合法的各有一句：不是 http 或 https、带账号口令、带查询串、带片段、没有主机、带空白、太长", () => {
    // null 表示这一条其实是合法的（`http:///v1` 的主机就叫 v1），留着当对照。
    const cases: [string, RegExp | null][] = [
      ["ftp://x", /http 或 https/],
      ["model.example.test", /http 或 https/],
      ["http:model.example.test", /http 或 https/],
      ["https://user:pw@model.example.test", /账号口令/],
      ["http://model.example.test/v1?x=1", /查询串/],
      ["http://model.example.test/v1#frag", /查询串/],
      ["http:///v1", null],
      ["http://", /http 或 https/],
      ["http://model.example.test/a b", /http 或 https/],
      ["http://model.example.test/\n", /http 或 https/],
      [`http://model.example.test/${"a".repeat(MAX)}`, /太长/],
    ];
    for (const [value, pattern] of cases) {
      const problem = modelUrlProblem(value, MAX);
      if (pattern === null) expect(problem, value).toBeUndefined();
      else expect(problem, value).toMatch(pattern);
    }
  });

  it("规范形式：主机小写、去默认端口、去末尾的斜杠；路径前缀留着", () => {
    expect(normalizeModelUrl("HTTP://Model.Example.Test:80/API/")).toBe(
      "http://model.example.test/API",
    );
    expect(normalizeModelUrl("https://model.example.test:443")).toBe("https://model.example.test");
    expect(normalizeModelUrl("http://127.0.0.1:11434/")).toBe("http://127.0.0.1:11434");
    expect(modelsUrl("http://127.0.0.1:11434")).toBe("http://127.0.0.1:11434/v1/models");
    expect(chatCompletionsUrl("http://127.0.0.1:11434")).toBe(
      "http://127.0.0.1:11434/v1/chat/completions",
    );
  });
});

describe("触发词表（IN-23）", () => {
  it("带「密码」要问、带 password 要问、「把端口改成 9000」不问；空文本不问", () => {
    expect(hasTrigger("数据库密码是多少")).toBe(true);
    expect(hasTrigger("the PASSWORD is in the env file")).toBe(true);
    expect(hasTrigger("把端口改成 9000")).toBe(false);
    expect(hasTrigger("")).toBe(false);
  });

  it("表里每个词单独出现都要问；大小写不分，_ 和 - 当空格（API_KEY、private-key）；词意对得上的中文都要问", () => {
    for (const word of TRIGGER_WORDS) expect(hasTrigger(`x ${word} y`), word).toBe(true);
    expect(hasTrigger("API_KEY 换了")).toBe(true);
    expect(hasTrigger("the private-key file")).toBe(true);
    expect(hasTrigger("认证头怎么写")).toBe(true);
    expect(hasTrigger("凭据、凭证、令牌、密钥、私钥、口令")).toBe(true);
  });

  it("不带凭据意思的常见句子不问（keyboard 里有 key 的音却没有 key 这个词）", () => {
    for (const text of ["帮我把这段重构一下", "the keyboard is broken", "跑一下 npm run build"]) {
      expect(hasTrigger(text), text).toBe(false);
    }
  });
});

describe("回应的形状（IN-24）：只有 confidence 是 0 到 1 的数才算答了", () => {
  it("过的：整数、小数、两端；包了一层说明的取第一个 { 到最后一个 }", () => {
    expect(parseConfidence('{"confidence":0.9}')).toBe(0.9);
    expect(parseConfidence('{"confidence": 0, "note": "x"}')).toBe(0);
    expect(parseConfidence('{"confidence":1}')).toBe(1);
    expect(parseConfidence('我觉得没有问题。{"confidence": 0.42} 以上。')).toBe(0.42);
  });

  it("不过的：缺 confidence、是字符串、1.2、-1、不是 JSON、不是对象、content 不是字符串", () => {
    for (const content of [
      '{"note":"x"}',
      '{"confidence":"0.9"}',
      '{"confidence":1.2}',
      '{"confidence":-1}',
      "看过了，没什么问题。",
      "[0.9]",
      "null",
      42,
      undefined,
      null,
    ]) {
      expect(parseConfidence(content), String(content)).toBeUndefined();
    }
  });

  it("从问一次的回应体里取：choices[0].message.content 是字符串才算；别的字段一概不看", () => {
    const reply = { choices: [{ message: { role: "assistant", content: '{"confidence":0.7}' } }] };
    expect(confidenceFromReply(reply)).toBe(0.7);
    expect(confidenceFromReply({ choices: [] })).toBeUndefined();
    expect(confidenceFromReply({ choices: [{ message: { content: "好的" } }] })).toBeUndefined();
    expect(
      confidenceFromReply({ choices: [{ delta: { content: '{"confidence":0.7}' } }] }),
    ).toBeUndefined();
    expect(confidenceFromReply(undefined)).toBeUndefined();
  });

  it("探活回应里读引擎名和模型名：data 是数组才算；owned_by 取前 40 个码点；没有就是空串", () => {
    expect(readModelsReply({ data: [{ id: "m1", owned_by: "llama.cpp" }] })).toEqual({
      backend: "llama.cpp",
      model: "m1",
    });
    expect(readModelsReply({ data: [] })).toEqual({ backend: "", model: "" });
    expect(readModelsReply({ data: [{ id: 7, owned_by: 9 }] })).toEqual({ backend: "", model: "" });
    expect(
      readModelsReply({ data: [{ id: "m", owned_by: "x".repeat(60) }] })?.backend,
    ).toHaveLength(40);
    expect(readModelsReply({ object: "list" })).toBeUndefined();
    expect(readModelsReply("nope")).toBeUndefined();
    expect(readModelsReply(undefined)).toBeUndefined();
  });
});

describe("配置的真变了（IN-11）与并回去", () => {
  it("只看带了的键；地址换成规范形式再比；一个都没变回 undefined", () => {
    expect(changesOf(DEFAULT_CONFIG, {})).toBeUndefined();
    expect(changesOf(DEFAULT_CONFIG, { enabled: true })).toBeUndefined();
    expect(changesOf(DEFAULT_CONFIG, { model: { threshold: 0.85 } })).toBeUndefined();
    expect(changesOf(DEFAULT_CONFIG, { model: { url: "http://Model.Example.Test:80/" } })).toEqual({
      url: { from: "", to: "http://model.example.test" },
    });
    expect(
      changesOf(DEFAULT_CONFIG, {
        enabled: false,
        model: { enabled: true, url: "http://127.0.0.1:1", timeoutMs: 300, threshold: 0.5 },
      }),
    ).toEqual({
      enabled: { from: true, to: false },
      modelEnabled: { from: false, to: true },
      url: { from: "", to: "http://127.0.0.1:1" },
      timeoutMs: { from: 6000, to: 300 },
      threshold: { from: 0.85, to: 0.5 },
    });
    // 只带了 model.enabled：其余四项不进 changes
    expect(Object.keys(changesOf(DEFAULT_CONFIG, { model: { enabled: true } }) ?? {})).toEqual([
      "modelEnabled",
    ]);
  });

  it("applyChanges 只动列出来的叶子", () => {
    expect(applyChanges(DEFAULT_CONFIG, { threshold: { from: 0.85, to: 0.9 } })).toEqual({
      ...DEFAULT_CONFIG,
      threshold: 0.9,
    });
  });

  it("缺省值（IN-10 的五项）：闸真、模型层假、地址空、超时 6000、阈值 0.85", () => {
    expect(DEFAULT_CONFIG).toEqual({
      enabled: true,
      modelEnabled: false,
      url: "",
      timeoutMs: 6000,
      threshold: 0.85,
    });
  });
});

describe("自检的两条样例（IN-18）", () => {
  it("恰好两条：credential 那条命中并脱敏、text 含 [REDACTED:；discussion 那条原样、hits 空", () => {
    const [credential, discussion] = runSelftestSamples(LIMITS.selftestTextMaxCodepoints);
    expect(credential.tag).toBe("credential");
    expect(credential.changed).toBe(true);
    expect(credential.hits.length).toBeGreaterThan(0);
    expect(credential.hits[0]?.count).toBe(1);
    expect(credential.text).toContain("[REDACTED:");
    expect(discussion.tag).toBe("discussion");
    expect(discussion.changed).toBe(false);
    expect(discussion.hits).toEqual([]);
    expect(discussion.text).toBe("这个 password 字段是不是格式错了？");
    expect(selftestPassed([credential, discussion])).toBe(true);
  });

  it("判定：第一条没脱敏、或第二条被误判，都不通过", () => {
    const [credential, discussion] = runSelftestSamples(LIMITS.selftestTextMaxCodepoints);
    expect(selftestPassed([{ ...credential, changed: false, hits: [] }, discussion])).toBe(false);
    expect(
      selftestPassed([
        credential,
        { ...discussion, changed: true, hits: [{ type: "x", count: 1 }] },
      ]),
    ).toBe(false);
    expect(selftestPassed([{ ...credential, hits: [] }, discussion])).toBe(false);
  });

  it("text 至多 120 个码点：取前 max 个码点，四字节字符算一个", () => {
    expect(cutCodepoints("𠮷".repeat(130), 120)).toHaveLength(120 * 2);
    expect([...cutCodepoints("𠮷".repeat(130), 120)]).toHaveLength(120);
  });
});

describe("最近记录的投影（IN-17）", () => {
  const P = "00000000-0000-4000-8000-000000000001";
  const S = "00000000-0000-4000-8000-000000000002";
  const at = (n: number): string => new Date(Date.UTC(2026, 10, 29, 0, 0, 0, n)).toISOString();
  const source: RecentSource[] = [
    {
      id: 1,
      type: "sessions.message.redacted",
      payload: {
        sessionId: S,
        projectId: P,
        direction: "in",
        hits: [{ type: "github-token", count: 2 }],
      },
      occurredAt: at(1),
    },
    {
      id: 2,
      type: "inspection.model.unanswered",
      payload: { reason: "timeout", projectId: P },
      occurredAt: at(2),
    },
    {
      id: 3,
      type: "inspection.model.flagged",
      payload: { sessionId: S, projectId: P, confidence: 0.91, traceId: "req-3" },
      occurredAt: at(3),
    },
    {
      id: 4,
      type: "inspection.selftest.run",
      payload: { passed: true, hits: [{ type: "anthropic-key", count: 1 }], actorId: P },
      occurredAt: at(4),
    },
    { id: 5, type: "sessions.session.started", payload: {}, occurredAt: at(5) },
    {
      id: 6,
      type: "inspection.model.unanswered",
      payload: { reason: "nope", projectId: P },
      occurredAt: at(6),
    },
    {
      id: 7,
      type: "sessions.message.redacted",
      payload: { sessionId: "not-a-uuid" },
      occurredAt: at(7),
    },
  ];

  it("四种各成一条、键随 kind 定、新的在前；别的类型和不合形状的跳过；不带正文", () => {
    const records = toRecentRecords(source, 30);
    expect(records.map((r) => r.kind)).toEqual(["selftest", "flagged", "unanswered", "redaction"]);
    expect(records[0]).toEqual({ at: at(4), kind: "selftest", detail: { passed: true } });
    expect(records[1]).toEqual({
      at: at(3),
      kind: "flagged",
      detail: { sessionId: S, projectId: P, confidence: 0.91 },
    });
    expect(records[2]).toEqual({ at: at(2), kind: "unanswered", detail: { reason: "timeout" } });
    expect(records[3]).toEqual({
      at: at(1),
      kind: "redaction",
      detail: {
        sessionId: S,
        projectId: P,
        direction: "in",
        hits: [{ type: "github-token", count: 2 }],
      },
    });
    expect(JSON.stringify(records)).not.toContain("req-3");
  });

  it("至多 max 条：造 35 条命中只回 30，最早的不在", () => {
    const many: RecentSource[] = Array.from({ length: 35 }, (_, i) => ({
      id: i + 1,
      type: "sessions.message.redacted",
      payload: {
        sessionId: S,
        projectId: P,
        direction: "in",
        hits: [{ type: "github-token", count: 1 }],
      },
      occurredAt: at(i),
    }));
    const records = toRecentRecords(many, 30);
    expect(records).toHaveLength(30);
    expect(records[0]?.at).toBe(at(34));
    expect(records.at(-1)?.at).toBe(at(5));
  });
});

describe("疑似提示那一句（IN-25）", () => {
  it("只有序号和置信度，没有正文；置信向下取整到百分之几", () => {
    expect(flaggedNotice(7, 0.9)).toBe(
      "安检提示：第 7 条消息疑似含真实凭据（置信 90%），已按原文发给代理。如果不是有意传输，请更换那枚凭据。",
    );
    expect(flaggedNotice(1, 0.999)).toContain("置信 99%");
  });
});
