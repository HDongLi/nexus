import type { ApiFailure } from "@nexus/api-client";
import { describe, expect, it } from "vitest";
import type { AssistantConfig } from "./assistants.ts";
import {
  assistantFormError,
  assistantFormOf,
  blankAssistantForm,
  createBody,
  parseArgs,
  parseEnv,
  parseEnvNames,
  saveFailureView,
  switchAdapter,
  updateBody,
  type AssistantFormState,
} from "./assistant-form.ts";
import { explainFailure, type FailureDetails } from "./failure.ts";

const config = (patch: Partial<AssistantConfig> = {}): AssistantConfig => ({
  id: "fake",
  name: "假助手",
  adapter: "ndjson",
  command: ["node", "fake-assistant.ts"],
  env: {},
  envNames: [],
  model: "",
  effort: "",
  resume: true,
  isDefault: false,
  available: true,
  createdAt: "2026-12-02T00:00:00.000Z",
  updatedAt: "2026-12-02T00:00:00.000Z",
  ...patch,
});

const form = (patch: Partial<AssistantFormState> = {}): AssistantFormState => ({
  ...blankAssistantForm(),
  name: "演示助手",
  executable: "node",
  ...patch,
});

describe("一行一个的写法怎么拆", () => {
  it("固定参数：一行一个，去掉首尾空白，空行不算", () => {
    expect(parseArgs("  --verbose \n\n  --port 8080\n")).toEqual(["--verbose", "--port 8080"]);
    expect(parseArgs("")).toEqual([]);
  });

  it("按名字透传：一行一个名字，空行不算；名字的式子留给服务器判", () => {
    expect(parseEnvNames("ANTHROPIC_AUTH_TOKEN\n\n  ANTHROPIC_BASE_URL \n")).toEqual([
      "ANTHROPIC_AUTH_TOKEN",
      "ANTHROPIC_BASE_URL",
    ]);
    expect(parseEnvNames("lower_case")).toEqual(["lower_case"]);
  });

  it("固定值：名字=值，只在第一个等号处分开；值开头的空格留着，行尾的空白不算值", () => {
    expect(parseEnv("FAKE_TASK_MODE=1\nGREETING= two words \nEMPTY=\nURL=a=b=c\n")).toEqual({
      FAKE_TASK_MODE: "1",
      GREETING: " two words",
      EMPTY: "",
      URL: "a=b=c",
    });
    expect(parseEnv("")).toEqual({});
  });

  it("固定值：没有等号的行、名字是空的行解析不了，说要怎么写", () => {
    expect(parseEnv("JUST_A_WORD")).toEqual({
      error: "第 1 行要写成「名字=值」，例如 FAKE_TASK_MODE=1",
    });
    expect(parseEnv("A=1\n=2")).toEqual({
      error: "第 2 行要写成「名字=值」，例如 FAKE_TASK_MODE=1",
    });
  });
});

describe("页面上先挡一遍：只拦明显的", () => {
  it("名字空着", () => {
    expect(assistantFormError(form({ name: "  " }))).toEqual({
      field: "name",
      message: "请输入名字",
    });
  });

  it("可执行文件空着", () => {
    expect(assistantFormError(form({ executable: "" }))).toEqual({
      field: "executable",
      message: "请输入可执行文件",
    });
  });

  it("固定值里有解析不了的行：那一块说话", () => {
    const invalid = assistantFormError(form({ env: "A=1\noops" }));
    expect(invalid?.field).toBe("env");
    expect(invalid?.message).toContain("第 2 行");
  });

  it("其余照服务器的规则：名字太长、名字的式子这些页面不拦", () => {
    expect(assistantFormError(form({ name: "x".repeat(100), envNames: "lower" }))).toBeNull();
  });
});

describe("登记的请求体", () => {
  it("通用线协议：可执行文件加固定参数；留空的可选键不带", () => {
    expect(
      createBody(
        form({
          executable: " node ",
          args: "--verbose\n--port 8080",
          env: "FAKE_TASK_MODE=1",
          envNames: "ANTHROPIC_AUTH_TOKEN",
        }),
      ),
    ).toEqual({
      name: "演示助手",
      adapter: "ndjson",
      command: ["node", "--verbose", "--port 8080"],
      env: { FAKE_TASK_MODE: "1" },
      envNames: ["ANTHROPIC_AUTH_TOKEN"],
    });
  });

  it("通用线协议不支持续接要明写；模型和用力程度在这个种类下不带", () => {
    const body = createBody(form({ adapter: "ndjson", resume: false, model: "opus" }));
    expect(body).toEqual({
      name: "演示助手",
      adapter: "ndjson",
      command: ["node"],
      resume: false,
    });
  });

  it("Claude Code：命令恰好一项，固定参数不带；模型和用力程度填了才带", () => {
    expect(
      createBody(
        form({
          adapter: "claude-code",
          executable: "claude",
          args: "--verbose",
          model: " sonnet ",
          effort: "high",
          resume: false,
        }),
      ),
    ).toEqual({
      name: "演示助手",
      adapter: "claude-code",
      command: ["claude"],
      model: "sonnet",
      effort: "high",
      // 续接恒为真：不带就是真，明写 false 服务器会拒。
    });
  });
});

describe("改的请求体：只带变了的键", () => {
  it("什么都没变回 undefined，这一步就不发", () => {
    const current = config();
    expect(updateBody(current, assistantFormOf(current))).toBeUndefined();
  });

  it("改名只带名字", () => {
    const current = config();
    expect(updateBody(current, { ...assistantFormOf(current), name: "改过的" })).toEqual({
      name: "改过的",
    });
  });

  it("编辑时表单预填：固定参数、环境变量两块各回各的多行框", () => {
    const current = config({
      adapter: "claude-code",
      command: ["claude"],
      env: { A: "1", B: "two" },
      envNames: ["X_TOKEN"],
      model: "opus",
      effort: "high",
    });
    expect(assistantFormOf(current)).toEqual({
      name: "假助手",
      adapter: "claude-code",
      executable: "claude",
      args: "",
      model: "opus",
      effort: "high",
      resume: true,
      envNames: "X_TOKEN",
      env: "A=1\nB=two",
    });
  });

  it("换成通用线协议：模型清空（服务器对合并后的整体判，不清会 400）；没变的键不带", () => {
    const current = config({
      adapter: "claude-code",
      command: ["claude"],
      model: "opus",
      effort: "high",
    });
    const body = updateBody(current, {
      ...assistantFormOf(current),
      adapter: "ndjson",
      executable: "node",
    });
    expect(body).toEqual({ adapter: "ndjson", command: ["node"], model: "", effort: "" });
  });

  it("换成 Claude Code：固定参数不带，续接写成真", () => {
    const current = config({ command: ["node", "fake-assistant.ts"], resume: false });
    const body = updateBody(current, {
      ...assistantFormOf(current),
      adapter: "claude-code",
      executable: "claude",
    });
    expect(body).toEqual({ adapter: "claude-code", command: ["claude"], resume: true });
  });

  it("环境变量两块：按名字透传的次序不讲究（服务器排序存），值变了才算变", () => {
    const current = config({ envNames: ["A", "B"], env: { A: "1" } });
    expect(updateBody(current, { ...assistantFormOf(current), envNames: "B\nA" })).toBeUndefined();
    expect(updateBody(current, { ...assistantFormOf(current), env: "A=2" })?.env).toEqual({
      A: "2",
    });
    // 清空：整体替换，用空数组和空对象。
    expect(updateBody(current, { ...assistantFormOf(current), envNames: "", env: "" })).toEqual({
      env: {},
      envNames: [],
    });
  });
});

describe("切换种类时已填的命令", () => {
  it("切到 Claude Code：可执行文件空着就填 claude；固定参数留在表单里（切回来还在），保存时不带", () => {
    const next = switchAdapter(form({ executable: "", args: "--verbose" }), "claude-code");
    expect(next.executable).toBe("claude");
    expect(next.args).toBe("--verbose");
    expect(createBody(next).command).toEqual(["claude"]);
  });

  it("切到 Claude Code 时已经填了可执行文件：不覆盖", () => {
    const next = switchAdapter(form({ executable: "node" }), "claude-code");
    expect(next.executable).toBe("node");
  });

  it("切回通用线协议：可执行文件原样", () => {
    const next = switchAdapter(form({ executable: "claude" }), "ndjson");
    expect(next.executable).toBe("claude");
    expect(next.adapter).toBe("ndjson");
  });
});

describe("保存失败之后显示什么、留在哪一块", () => {
  const failure = (patch: Partial<ApiFailure>): ApiFailure => ({
    status: 500,
    code: "internal_error",
    message: "服务器内部错误",
    requestId: "r-1",
    ...patch,
  });
  const view = (
    hit: ApiFailure,
    details: FailureDetails = {},
    mode: "create" | "edit" = "create",
  ) => saveFailureView({ mode, failure: hit, details, text: explainFailure(hit, details) });

  it("固定值里像密钥的值被拒（400，用例点名 env）：那句话显示在环境变量那一块", () => {
    const said = "这里不存密钥：把它放进运行平台那个账号的环境变量，名字填到『按名字透传』";
    const hit = failure({ status: 400, code: "invalid_request", message: said });
    expect(view(hit, { field: "env" })).toEqual({
      where: "env",
      title: "环境变量没存上",
      detail: said,
      canSave: true,
    });
  });

  it("环境变量的名字不合式子（400，逐条的校验话）：也在那一块，把每一句原样显示", () => {
    const hit = failure({ status: 400, code: "invalid_request", message: "请求参数不合法" });
    const result = view(hit, {
      issues: [{ path: "envNames.0", message: "环境变量的名字要像大写标识符" }],
    });
    expect(result.where).toBe("env");
    expect(result.detail).toBe("环境变量的名字要像大写标识符");
  });

  it("别的 400（名字太长这类）：对话框底部，照服务器的话原样说", () => {
    const hit = failure({
      status: 400,
      code: "invalid_request",
      message: "名字要在 1 到 64 个码点之间",
    });
    expect(view(hit, { field: "name" })).toEqual({
      where: "form",
      title: "提交的内容不合法",
      detail: "名字要在 1 到 64 个码点之间",
      canSave: true,
    });
  });

  it("编辑时助手已经被别人删了（404）：说清了，只留取消", () => {
    const hit = failure({ status: 404, code: "not_found", message: "没有这个助手" });
    expect(view(hit, {}, "edit")).toEqual({
      where: "form",
      title: "这个助手已经被删掉了",
      detail: "填的内容都没有存。关掉对话框，清单会跟着更新。",
      canSave: false,
    });
  });

  it("编号被占用（409）：登记时表单里没有编号这一栏，就在底部说", () => {
    const hit = failure({ status: 409, code: "sessions_assistant_taken", message: "x" });
    expect(view(hit)).toEqual({
      where: "form",
      title: "编号已被占用",
      detail: "换一个编号再试。",
      canSave: true,
    });
  });

  it("服务器出了问题：带请求号", () => {
    const result = view(failure({}));
    expect(result.where).toBe("form");
    expect(result.canSave).toBe(true);
    expect(result.requestId).toBe("r-1");
  });
});
