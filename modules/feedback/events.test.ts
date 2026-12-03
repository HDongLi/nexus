import { eventName } from "@nexus/contracts";
import { describe, expect, it } from "vitest";
import {
  feedbackEventNames,
  itemAcceptedPayload,
  itemCompletedPayload,
  itemCreatedPayload,
  itemNotedPayload,
  itemQuestionedPayload,
  itemRejectedPayload,
  itemRepliedPayload,
  itemReturnedPayload,
  payloadSchemas,
} from "./events.ts";

/**
 * 八个事件的形状（规格 FB-33、FB-34、FB-36 的单元那一半；设计 11「验证」）：
 * 名字过 eventName；payload 的键集合与规格的表一致；形状里没有正文一类的字段——订阅事件的规则引擎拿不到意见的正文，
 * 靠这道形状闸保住。
 */

const ITEM = "11111111-1111-4111-8111-111111111111";
const PROJECT = "22222222-2222-4222-8222-222222222222";
const TASK = "33333333-3333-4333-8333-333333333333";
const ACTOR = "44444444-4444-4444-8444-444444444444";
const COMMIT = "a".repeat(40);
const BASE = { itemId: ITEM, projectId: PROJECT, type: "bug", actorId: ACTOR };

/** 规格事件表的键，逐事件。 */
const KEYS: Record<string, string[]> = {
  "feedback.item.created": ["actorId", "itemId", "projectId", "type"],
  "feedback.item.accepted": ["actorId", "itemId", "projectId", "taskId"],
  "feedback.item.rejected": ["actorId", "itemId", "projectId"],
  "feedback.item.questioned": ["actorId", "itemId", "projectId"],
  "feedback.item.replied": ["actorId", "itemId", "projectId", "reopened"],
  "feedback.item.completed": ["itemId", "mergeCommit", "projectId", "taskId"],
  "feedback.item.returned": ["cause", "itemId", "projectId", "taskId"],
  "feedback.item.noted": ["actorId", "itemId"],
};

const fieldsOf = (schema: { shape: Record<string, unknown> }): string[] =>
  Object.keys(schema.shape).sort();

describe("八个事件名（FB-35）", () => {
  it("都过 eventName，source 是 feedback 的三段名", () => {
    expect(feedbackEventNames).toHaveLength(8);
    for (const name of feedbackEventNames) {
      expect(eventName.safeParse(name).success, name).toBe(true);
      expect(name.split(".")[0]).toBe("feedback");
    }
  });
});

describe("payload 的键集合照规格的表（FB-35），没有正文一类的字段（FB-36）", () => {
  const schemas = {
    "feedback.item.created": itemCreatedPayload,
    "feedback.item.accepted": itemAcceptedPayload,
    "feedback.item.rejected": itemRejectedPayload,
    "feedback.item.questioned": itemQuestionedPayload,
    "feedback.item.replied": itemRepliedPayload,
    "feedback.item.completed": itemCompletedPayload,
    "feedback.item.returned": itemReturnedPayload,
    "feedback.item.noted": itemNotedPayload,
  };
  const TEXT_LIKE = /text|body|content|report|message|note|answer|reply|path|dir|cwd/i;

  for (const [name, schema] of Object.entries(schemas)) {
    it(`${name}：恰好那几个键，严格对象`, () => {
      expect(fieldsOf(schema)).toEqual(KEYS[name]);
      expect(schema.def.type).toBe("object");
      const parsed = schema.safeParse({});
      expect(parsed.success).toBe(false);
    });
    it(`${name}：没有哪个键像正文、路径`, () => {
      for (const key of fieldsOf(schema)) expect(TEXT_LIKE.test(key), key).toBe(false);
    });
  }

  it("登记里恰好八个，和事件名一一对应", () => {
    expect(Object.keys(payloadSchemas).sort()).toEqual([...feedbackEventNames].sort());
  });

  it("多一个键当场拒：created 带 text、noted 带 projectId、completed 带 actorId 都不合形状", () => {
    expect(itemCreatedPayload.safeParse(BASE).success).toBe(true);
    expect(itemCreatedPayload.safeParse({ ...BASE, text: "正文" }).success).toBe(false);
    expect(itemNotedPayload.safeParse({ itemId: ITEM, actorId: ACTOR }).success).toBe(true);
    expect(
      itemNotedPayload.safeParse({ itemId: ITEM, projectId: PROJECT, actorId: ACTOR }).success,
    ).toBe(false);
    expect(
      itemCompletedPayload.safeParse({
        itemId: ITEM,
        projectId: PROJECT,
        taskId: TASK,
        mergeCommit: COMMIT,
      }).success,
    ).toBe(true);
    expect(
      itemCompletedPayload.safeParse({
        itemId: ITEM,
        projectId: PROJECT,
        taskId: TASK,
        mergeCommit: COMMIT,
        actorId: ACTOR,
      }).success,
    ).toBe(false);
  });

  it("枚举与短法：type 三值、reopened 布尔、cause 三值（含 missing）、mergeCommit 空串或四十位小写十六进制", () => {
    expect(
      itemReturnedPayload.safeParse({
        itemId: ITEM,
        projectId: PROJECT,
        taskId: TASK,
        cause: "missing",
      }).success,
    ).toBe(true);
    expect(
      itemReturnedPayload.safeParse({
        itemId: ITEM,
        projectId: PROJECT,
        taskId: TASK,
        cause: "error",
      }).success,
    ).toBe(false);
    const completed = { itemId: ITEM, projectId: PROJECT, taskId: TASK };
    expect(itemCompletedPayload.safeParse({ ...completed, mergeCommit: "" }).success).toBe(true);
    expect(
      itemCompletedPayload.safeParse({ ...completed, mergeCommit: COMMIT.toUpperCase() }).success,
    ).toBe(false);
    expect(itemCompletedPayload.safeParse({ ...completed, mergeCommit: "abc" }).success).toBe(
      false,
    );
    expect(itemCreatedPayload.safeParse({ ...BASE, type: "urgent" }).success).toBe(false);
    expect(
      itemRepliedPayload.safeParse({
        itemId: ITEM,
        projectId: PROJECT,
        reopened: 1,
        actorId: ACTOR,
      }).success,
    ).toBe(false);
  });
});
