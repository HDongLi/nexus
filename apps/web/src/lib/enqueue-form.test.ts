import { describe, expect, it } from "vitest";
import {
  enqueueBody,
  enqueueFormError,
  enqueueReducer,
  initialEnqueueForm,
  type EnqueueFormState,
} from "./enqueue-form.ts";
import { DEDUPE_KEY_MAX_CODEPOINTS, TASK_TEXT_MAX_CODEPOINTS } from "./queue.ts";

const BLOCKED = {
  title: "任务说明被拦下了",
  detail: "内容里有像凭据的东西，这段说明没有入队，哪里都没有留下。检查后再试。",
};
const GONE = { title: "需要登录", detail: "登录已失效，请重新登录。" };

/** 走到「提交中」：填好说明、发出去。 */
const submitting = (state = initialEnqueueForm()): EnqueueFormState =>
  enqueueReducer(
    enqueueReducer(state, { type: "edit", field: "text", value: "把登录页的标题改成蓝色" }),
    { type: "submit" },
  );

describe("入队框的状态机（设计 05「页面」）", () => {
  it("一开始：说明空、优先级普通、判重键空、什么结局都没有", () => {
    expect(initialEnqueueForm()).toEqual({
      text: "",
      priority: "normal",
      dedupeKey: "",
      submitting: false,
      invalid: null,
      failure: null,
      blockedHits: null,
      redacted: null,
    });
  });

  it("发出去之后是提交中，上一次的结局清掉", () => {
    const state = enqueueReducer(submitting(), {
      type: "failed",
      explanation: { title: "出错了", detail: "稍后再试。" },
    });
    expect(state.failure?.title).toBe("出错了");
    const again = enqueueReducer(state, { type: "submit" });
    expect(again.submitting).toBe(true);
    expect(again.failure).toBeNull();
    expect(again.blockedHits).toBeNull();
    expect(again.redacted).toBeNull();
  });

  it("成功：说明和判重键清空、优先级留着；没脱敏就不提脱敏", () => {
    const filled = enqueueReducer(submitting(), {
      type: "edit",
      field: "dedupeKey",
      value: "发布-11-29",
    });
    const done = enqueueReducer(filled, { type: "succeeded", hits: undefined });
    expect(done).toEqual({
      ...initialEnqueueForm(),
      redacted: null,
    });
    const high = enqueueReducer(enqueueReducer(submitting(), { type: "priority", value: "high" }), {
      type: "succeeded",
      hits: [],
    });
    expect(high.priority).toBe("high");
    expect(high.redacted).toBeNull();
    expect(high.submitting).toBe(false);
  });

  it("成功且脱敏过：记下脱敏了几项（各类次数之和），到下一次提交才换", () => {
    const done = enqueueReducer(submitting(), {
      type: "succeeded",
      hits: [
        { type: "github-token", count: 1 },
        { type: "jwt", count: 2 },
      ],
    });
    expect(done.redacted).toBe(3);
    expect(done.text).toBe("");
    // 人接着改下一条：脱敏的那句还在（它说的是上一条），再提交才清。
    const edited = enqueueReducer(done, { type: "edit", field: "text", value: "下一条" });
    expect(edited.redacted).toBe(3);
    expect(enqueueReducer(edited, { type: "submit" }).redacted).toBeNull();
  });

  it("被安检拦下：说明留在框里让人改，命中的类型和次数常显", () => {
    const state = enqueueReducer(submitting(), {
      type: "blocked",
      explanation: BLOCKED,
      hits: [{ type: "github-token", count: 1 }],
    });
    expect(state.submitting).toBe(false);
    expect(state.text).toBe("把登录页的标题改成蓝色");
    expect(state.failure).toEqual(BLOCKED);
    expect(state.blockedHits).toEqual([{ type: "github-token", count: 1 }]);
  });

  it("别的失败：说明留在框里，原因常显，没有命中可说", () => {
    const state = enqueueReducer(
      enqueueReducer(submitting(), { type: "blocked", explanation: BLOCKED, hits: [] }),
      { type: "submit" },
    );
    const failed = enqueueReducer(state, { type: "failed", explanation: GONE });
    expect(failed.text).toBe("把登录页的标题改成蓝色");
    expect(failed.failure).toEqual(GONE);
    expect(failed.blockedHits).toBeNull();
    expect(failed.submitting).toBe(false);
  });

  it("登录没了：只解除提交中，不留任何结局（页面正在离开）", () => {
    const state = enqueueReducer(submitting(), { type: "settled" });
    expect(state.submitting).toBe(false);
    expect(state.failure).toBeNull();
    expect(state.text).toBe("把登录页的标题改成蓝色");
  });

  it("页面上的校验没过：不提交，那句话挨着出错的字段；那一栏一改就撤，改另一栏不撤", () => {
    const empty = enqueueReducer(initialEnqueueForm(), {
      type: "invalid",
      field: "text",
      message: "先写要它做什么。",
    });
    expect(empty.submitting).toBe(false);
    expect(empty.invalid).toEqual({ field: "text", message: "先写要它做什么。" });
    // 改判重键：说明那句还在。
    const otherField = enqueueReducer(empty, { type: "edit", field: "dedupeKey", value: "k" });
    expect(otherField.invalid?.field).toBe("text");
    const fixed = enqueueReducer(otherField, { type: "edit", field: "text", value: "有话了" });
    expect(fixed.invalid).toBeNull();
  });
});

describe("发出去之前先挡一遍（规格 Q-08、Q-12 的上限）", () => {
  it("空的、全是空白的说明不能提交", () => {
    expect(enqueueFormError({ text: "", dedupeKey: "" })).toEqual({
      field: "text",
      message: "先写要它做什么。",
    });
    expect(enqueueFormError({ text: "  \n ", dedupeKey: "" })?.field).toBe("text");
  });

  it("说明两万个码点以内放行，超了拦下；四字节字符按一个码点数", () => {
    expect(
      enqueueFormError({ text: "🛰".repeat(TASK_TEXT_MAX_CODEPOINTS), dedupeKey: "" }),
    ).toBeNull();
    expect(
      enqueueFormError({ text: "研".repeat(TASK_TEXT_MAX_CODEPOINTS + 1), dedupeKey: "" })?.field,
    ).toBe("text");
  });

  it("判重键一百二十八个码点以内放行，超了拦下；空着是可省", () => {
    expect(
      enqueueFormError({ text: "有话", dedupeKey: "k".repeat(DEDUPE_KEY_MAX_CODEPOINTS) }),
    ).toBeNull();
    expect(
      enqueueFormError({ text: "有话", dedupeKey: "k".repeat(DEDUPE_KEY_MAX_CODEPOINTS + 1) })
        ?.field,
    ).toBe("dedupeKey");
    expect(enqueueFormError({ text: "有话", dedupeKey: "" })).toBeNull();
  });

  it("请求体：说明和判重键去掉首尾空白，判重键空着就不带这个键", () => {
    expect(enqueueBody({ text: "  做事 \n", priority: "low", dedupeKey: "  k1  " })).toEqual({
      text: "做事",
      priority: "low",
      dedupeKey: "k1",
    });
    const body = enqueueBody({ text: "做事", priority: "normal", dedupeKey: "   " });
    expect(body).toEqual({ text: "做事", priority: "normal" });
    expect("dedupeKey" in body).toBe(false);
  });
});
