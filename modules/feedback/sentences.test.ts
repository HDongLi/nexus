import { describe, expect, it } from "vitest";
import { acceptedAnswer, completedNotice, returnedNotice, shortTask } from "./sentences.ts";

/** 平台写的几句句子（规格 FB-26、FB-28 的例句；设计 11「任务收场的处置」的表）：提交号前七位、任务编号前八位、没有改动。 */

const TASK = "1a2b3c4d-9999-4999-8999-999999999999";
const COMMIT = "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b";

describe("句子", () => {
  it("接受的答复带工程短名和任务编号前八位", () => {
    expect(acceptedAnswer("alpha", TASK)).toBe(
      "已接受，已进入工程 alpha 的队列（任务 1a2b3c4d）。做完后会在这里通知。",
    );
    expect(shortTask(TASK)).toBe("1a2b3c4d");
  });

  it("完成：有合并提交带前七位，没有就说没有改动", () => {
    expect(completedNotice(COMMIT)).toBe(
      "你报的意见已处理：队列任务完成，改动已合入（提交 1a2b3c4）。",
    );
    expect(completedNotice("")).toBe("你报的意见已处理：队列任务完成，这次没有需要合入的改动。");
  });

  it("没做成：失败带队列写的原因，已取消，找不到", () => {
    const tail = "意见已回到待分拣，会有人再看。";
    expect(returnedNotice(TASK, "failed", "代理报告失败")).toBe(
      `你报的意见这次没有做成：队列任务 1a2b3c4d 失败（代理报告失败）。${tail}`,
    );
    expect(returnedNotice(TASK, "canceled", "")).toBe(
      `你报的意见这次没有做成：队列任务 1a2b3c4d 被取消。${tail}`,
    );
    expect(returnedNotice(TASK, "missing", "")).toBe(
      `你报的意见在队列里的那条任务找不到了（不该发生）。${tail}`,
    );
  });
});
