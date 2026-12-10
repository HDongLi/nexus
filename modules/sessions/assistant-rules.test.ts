import { describe, expect, it } from "vitest";
import { codepoints } from "./schemas.ts";
import {
  assistantIdAccepted,
  checkAssistant,
  credentialHit,
  type AssistantFields,
  type AssistantInput,
} from "./assistant-rules.ts";

/**
 * 助手的规则表（设计 04b「规则」，2026-12-02 T-0067）：表驱动，不碰数据库。
 * 每个字段一条：合格回 ok 加规范形式，不合格回 invalid 加是哪个字段、为什么。
 * 「这个适配器用不上的键带了就 400」也在这里判：明说比悄悄忽略好排障。
 */

const invalid = (field: string) => ({ kind: "invalid", field });

/** 最朴素的一份合格输入：通用线协议，一个可执行文件。 */
const BASE: AssistantInput = { name: "甲", adapter: "ndjson", command: ["node"] };

/** 合格结果的规范形式（断言失败时把整份结果摊开）。 */
function valueOf(input: AssistantInput): AssistantFields {
  const result = checkAssistant(input);
  if (result.kind !== "ok") throw new Error(`应当合格，却回了 ${result.field}：${result.reason}`);
  return result.value;
}

describe("编号（同任务名的式子）", () => {
  it("字母、数字、短横线、下划线，1 到 40 个", () => {
    for (const id of ["a", "fake", "a-1_x", "A".repeat(40)]) {
      expect(assistantIdAccepted(id), id).toBe(true);
    }
    for (const id of ["", "a.b", "含中文", "a b", "A".repeat(41), "a/b"]) {
      expect(assistantIdAccepted(id), id).toBe(false);
    }
  });

  it("checkAssistant 也判编号：种子那条路只过它（2026-12-02 集成测试实弹：带空格的编号曾灌进库里）", () => {
    expect(checkAssistant({ ...BASE, id: "含 空格" })).toMatchObject(invalid("id"));
    expect(valueOf({ ...BASE, id: "ok-1" }).name).toBe("甲");
  });
});

describe("名字", () => {
  it("去掉首尾空白后 1 到 64 个码点，存的是去了空白的那个；四字节字符算一个码点", () => {
    expect(valueOf({ ...BASE, name: "  甲乙  " }).name).toBe("甲乙");
    expect(codepoints(valueOf({ ...BASE, name: "𠀋".repeat(64) }).name)).toBe(64);
    for (const name of ["", "   ", "字".repeat(65)]) {
      expect(checkAssistant({ ...BASE, name }), JSON.stringify(name)).toMatchObject(
        invalid("name"),
      );
    }
  });

  it("不许含控制字符（U+0000 到 U+001F、U+007F）", () => {
    for (const name of ["甲\n乙", "甲\u007f", "\u0000"]) {
      expect(checkAssistant({ ...BASE, name }), JSON.stringify(name)).toMatchObject(
        invalid("name"),
      );
    }
  });
});

describe("适配器", () => {
  it("ndjson、claude-code、openhands 三选一；省略按 ndjson（种子那一份沿用旧形状）", () => {
    expect(valueOf({ ...BASE, adapter: undefined }).adapter).toBe("ndjson");
    expect(valueOf({ ...BASE, adapter: "claude-code" }).adapter).toBe("claude-code");
    expect(valueOf({ name: "OH", adapter: "openhands" }).adapter).toBe("openhands");
    expect(checkAssistant({ ...BASE, adapter: "gpt" as unknown as "ndjson" })).toMatchObject(
      invalid("adapter"),
    );
  });
});

describe("命令", () => {
  it("1 到 64 个参数，每个 1 到 4096 个字符；第一个是可执行文件", () => {
    for (const command of [[], [""], ["x", ""], ["x".repeat(4097)]]) {
      expect(checkAssistant({ ...BASE, command }), JSON.stringify(command)).toMatchObject(
        invalid("command"),
      );
    }
    const many = Array.from({ length: 64 }, (_, i) => `arg-${String(i)}`);
    expect(valueOf({ ...BASE, command: many }).command).toEqual(many);
    expect(checkAssistant({ ...BASE, command: [...many, "over"] })).toMatchObject(
      invalid("command"),
    );
  });

  it("每个参数是单行、没有控制字符", () => {
    for (const bad of ["a\nb", "a\rb", "a\tb", "a\u0000b", "a\u001fb", "a\u007fb", "\n"]) {
      expect(
        checkAssistant({ ...BASE, command: ["node", bad] }),
        JSON.stringify(bad),
      ).toMatchObject(invalid("command"));
    }
    // 空格、引号、& < > % 不是控制字符：经 cmd.exe 也完好（设计 04b 实测记录 L）。
    expect(
      valueOf({ ...BASE, command: ["node", 'say "hi" now', "a & b < c > d", "100%"] }).command,
    ).toEqual(["node", 'say "hi" now', "a & b < c > d", "100%"]);
  });

  it("claude-code 恰好一项：旗标平台自己拼，免得两边给的互相顶掉", () => {
    expect(
      checkAssistant({ ...BASE, adapter: "claude-code", command: ["claude", "-p"] }),
    ).toMatchObject(invalid("command"));
    expect(valueOf({ ...BASE, adapter: "claude-code", command: ["claude"] }).command).toEqual([
      "claude",
    ]);
  });
});

describe("固定值的环境变量", () => {
  it("至多 64 项；名字 ^[A-Z_][A-Z0-9_]*$；不许以 NEXUS_ 开头（平台给的三样不许盖）；值不含控制字符", () => {
    for (const env of [
      { "": "v" },
      { lower: "v" },
      { "1ABC": "v" },
      { "A-B": "v" },
      { NEXUS_SESSION_ID: "x" },
      { NEXUS_X: "x" },
      { K: "v\n" },
    ]) {
      expect(checkAssistant({ ...BASE, env }), JSON.stringify(env)).toMatchObject(invalid("env"));
    }
    expect(valueOf({ ...BASE, env: { K: "v", _X: "", A_1: "y" } }).env).toEqual({
      K: "v",
      _X: "",
      A_1: "y",
    });
    const many = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`K${String(i)}`, "v"]));
    expect(valueOf({ ...BASE, env: many }).env).toEqual(many);
    expect(checkAssistant({ ...BASE, env: { ...many, OVER: "v" } })).toMatchObject(invalid("env"));
  });

  it("凭据样式的值回 400，话里提示改用按名字透传（设计 04b 待裁点 1）", () => {
    const secrets = [
      "sk-ant-abcdefghijklmnopqrstuvwxyz",
      "sk-abcdefghijklmnopqrstuvwxyz",
      "AKIAABCDEFGHIJKLMNOP",
      "ghp_abcdefghijklmnopqrstuvwxyz",
      "xoxb-1234567890abc",
      "AIzaabcdefghijklmnopqrstuvwxyz012345",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop",
      "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----",
    ];
    for (const value of secrets) {
      const result = checkAssistant({ ...BASE, env: { TOKEN: value } });
      expect(result, value.slice(0, 16)).toMatchObject(invalid("env"));
      expect(result.kind === "invalid" && result.reason).toContain("按名字透传");
    }
    // 普通的值不挨着。
    expect(valueOf({ ...BASE, env: { FAKE_TASK_MODE: "1", LANG: "zh_CN.UTF-8" } }).env).toEqual({
      FAKE_TASK_MODE: "1",
      LANG: "zh_CN.UTF-8",
    });
  });

  it("credentialHit 只看值，回命中的类型；没有回 undefined", () => {
    expect(credentialHit("sk-ant-abcdefghijklmnopqrstuvwxyz")).toBe("anthropic-key");
    expect(credentialHit("1")).toBeUndefined();
  });
});

describe("按名字透传", () => {
  it("至多 32 个名字，同环境变量名字的式子，不重复，不许以 NEXUS_ 开头", () => {
    for (const names of [["lower"], ["A", "A"], ["NEXUS_SESSION_ID"], ["3X"]]) {
      expect(checkAssistant({ ...BASE, envNames: names }), names.join()).toMatchObject(
        invalid("envNames"),
      );
    }
    const many = Array.from({ length: 32 }, (_, i) => `K${String(i)}`);
    expect(valueOf({ ...BASE, envNames: many }).envNames).toEqual([...many].sort());
    expect(checkAssistant({ ...BASE, envNames: [...many, "OVER"] })).toMatchObject(
      invalid("envNames"),
    );
    // 次序不讲究：存的时候排序，「真变了才写」的比较才稳。
    expect(valueOf({ ...BASE, envNames: ["B", "A"] }).envNames).toEqual(["A", "B"]);
  });
});

describe("模型与用力程度", () => {
  it("模型可省或空串；1 到 120 个字符、不含空白；只对 claude-code 有意义", () => {
    for (const model of ["a b", "a\nb", "x".repeat(121), "\t"]) {
      expect(
        checkAssistant({ ...BASE, adapter: "claude-code", command: ["claude"], model }),
        JSON.stringify(model),
      ).toMatchObject(invalid("model"));
    }
    expect(
      valueOf({ ...BASE, adapter: "claude-code", command: ["claude"], model: "claude-sonnet-4-5" })
        .model,
    ).toBe("claude-sonnet-4-5");
    expect(valueOf({ ...BASE, adapter: "claude-code", command: ["claude"], model: "" }).model).toBe(
      "",
    );
  });

  it("用力程度五档之一；空串等于留空", () => {
    for (const effort of ["low", "medium", "high", "xhigh", "max", ""]) {
      expect(
        valueOf({ ...BASE, adapter: "claude-code", command: ["claude"], effort }).effort,
        effort,
      ).toBe(effort);
    }
    expect(
      checkAssistant({ ...BASE, adapter: "claude-code", command: ["claude"], effort: "ultra" }),
    ).toMatchObject(invalid("effort"));
  });

  it("ndjson 带 model、effort：这个适配器用不上，400；空串不算带了", () => {
    expect(checkAssistant({ ...BASE, model: "m" })).toMatchObject(invalid("model"));
    expect(checkAssistant({ ...BASE, effort: "high" })).toMatchObject(invalid("effort"));
    // 改的时候把原来的值清掉：换了适配器之后要把用不上的键清空，空串放行。
    expect(valueOf({ ...BASE, model: "", effort: "" })).toMatchObject({ model: "", effort: "" });
  });
});

describe("续接与默认", () => {
  it("resume 可省，缺省真；claude-code 恒为真——明写 false 是 400，明写 true 或省略都收", () => {
    expect(valueOf(BASE).resume).toBe(true);
    expect(valueOf({ ...BASE, resume: false }).resume).toBe(false);
    expect(
      checkAssistant({ ...BASE, adapter: "claude-code", command: ["claude"], resume: false }),
    ).toMatchObject(invalid("resume"));
    expect(valueOf({ ...BASE, adapter: "claude-code", command: ["claude"] }).resume).toBe(true);
  });

  it("缺省值：env 空对象、envNames 空数组、model 与 effort 空串、isDefault 假、skills 与 mcpServers 空数组", () => {
    expect(valueOf(BASE)).toEqual({
      name: "甲",
      adapter: "ndjson",
      command: ["node"],
      env: {},
      envNames: [],
      model: "",
      effort: "",
      resume: true,
      isDefault: false,
      skills: [],
      mcpServers: [],
    });
  });

  it("openhands 规则（2026-12-10 T-0113 §2.1 & §5）：command 必须留空，resume 禁 false，skills/mcpServers 仅 openhands 支持且过凭据安检", () => {
    expect(
      checkAssistant({ name: "OH", adapter: "openhands", command: ["openhands"] }),
    ).toMatchObject(invalid("command"));
    expect(checkAssistant({ name: "OH", adapter: "openhands", resume: false })).toMatchObject(
      invalid("resume"),
    );
    expect(checkAssistant({ ...BASE, skills: ["tdd"] })).toMatchObject(invalid("skills"));
    expect(
      checkAssistant({
        ...BASE,
        mcpServers: [{ name: "docs", transport: "http", url: "http://127.0.0.1:9000/mcp" }],
      }),
    ).toMatchObject(invalid("mcpServers"));

    // MCP stdio env 凭据安检 + http URL 禁账密与密钥
    expect(
      checkAssistant({
        name: "OH",
        adapter: "openhands",
        mcpServers: [
          {
            name: "bad",
            transport: "stdio",
            command: "npx",
            env: { TOKEN: "sk-ant-abcdefghijklmnopqrstuvwxyz" },
          },
        ],
      }),
    ).toMatchObject(invalid("mcpServers"));
    expect(
      checkAssistant({
        name: "OH",
        adapter: "openhands",
        mcpServers: [{ name: "bad-url", transport: "sse", url: "https://u:p@example.com/sse" }],
      }),
    ).toMatchObject(invalid("mcpServers"));

    const ok = valueOf({
      name: "OH",
      adapter: "openhands",
      model: "claude-sonnet-4-5",
      effort: "high",
      skills: ["tdd", "code-review"],
      mcpServers: [
        {
          name: "local-mcp",
          transport: "stdio",
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-memory"],
          envNames: ["MCP_TOKEN"],
        },
        {
          name: "remote-mcp",
          transport: "http",
          url: "https://mcp.example.com/v1",
          authEnvName: "REMOTE_MCP_TOKEN",
        },
      ],
    });
    expect(ok.command).toEqual([]);
    expect(ok.resume).toBe(true);
    expect(ok.skills).toEqual(["tdd", "code-review"]);
    expect(ok.mcpServers).toHaveLength(2);
  });
});
