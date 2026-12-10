import { describe, expect, it } from "vitest";
import type { AssistantConfig } from "./assistants.ts";
import {
  assistantFormError,
  assistantFormOf,
  blankAssistantForm,
  createBody,
  switchAdapter,
  updateBody,
  type AssistantFormState,
} from "./assistant-form.ts";

const makeOpenhandsConfig = (patch: Partial<AssistantConfig> = {}): AssistantConfig => ({
  id: "oh-main",
  name: "主力 OpenHands",
  adapter: "openhands",
  command: [],
  env: {},
  envNames: ["OPENAI_API_KEY"],
  model: "qwen-coder-plus",
  effort: "high",
  resume: true,
  isDefault: false,
  available: true,
  skills: ["code-review", "tdd"],
  mcpServers: [],
  createdAt: "2026-12-10T00:00:00.000Z",
  updatedAt: "2026-12-10T00:00:00.000Z",
  ...patch,
});

const makeForm = (patch: Partial<AssistantFormState> = {}): AssistantFormState => ({
  ...blankAssistantForm(),
  name: "主力 OpenHands",
  adapter: "openhands",
  ...patch,
});

describe("OpenHands 助手表单规则与请求体（2026-12-10 T-0114 设计 1B §5、§6）", () => {
  it("OpenHands 免填可执行文件；技能名必须符合 TASK_NAME_PATTERN 且不重复", () => {
    expect(assistantFormError(makeForm({ executable: "" }))).toBeNull();
    expect(assistantFormError(makeForm({ skills: "code-review\ntdd_1" }))).toBeNull();
    expect(assistantFormError(makeForm({ skills: "中文技能" }))?.field).toBe("skills");
    expect(assistantFormError(makeForm({ skills: "dup\ndup" }))).toEqual({
      field: "skills",
      message: "技能名不许重复",
    });
  });

  it("createBody 对 OpenHands 恒发空 command: []，支持模型/用力程度/技能白名单，禁传 resume: false", () => {
    const body = createBody(
      makeForm({
        executable: "ignored-bin",
        args: "--ignored",
        model: " qwen-coder-plus ",
        effort: "medium",
        resume: false,
        skills: " code-review \n\n tdd ",
        envNames: "OPENAI_API_KEY",
      }),
    );
    expect(body).toEqual({
      name: "主力 OpenHands",
      adapter: "openhands",
      command: [],
      model: "qwen-coder-plus",
      effort: "medium",
      skills: ["code-review", "tdd"],
      envNames: ["OPENAI_API_KEY"],
    });
  });

  it("assistantFormOf 与 updateBody 正确还原和差分 OpenHands 配置及种类切换", () => {
    const current = makeOpenhandsConfig();
    const initial = assistantFormOf(current);
    expect(initial.skills).toBe("code-review\ntdd");
    expect(updateBody(current, initial)).toBeUndefined();

    expect(updateBody(current, { ...initial, skills: "code-review" })).toEqual({
      skills: ["code-review"],
    });

    const switchedBack = switchAdapter({ ...initial, executable: "node" }, "ndjson");
    expect(updateBody(current, switchedBack)).toEqual({
      adapter: "ndjson",
      command: ["node"],
      model: "",
      effort: "",
      skills: [],
    });
  });
});
