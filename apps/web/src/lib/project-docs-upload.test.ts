import { describe, expect, it } from "vitest";
import { NETWORK_FAILURE } from "./failure.ts";
import { fail, harness, MIB, record } from "./project-docs-fake-server.ts";
import { RETRY_DELAYS_MS } from "./project-docs-upload.ts";

/**
 * 上传队列：切片、串行、退避重试、放弃、409 回探、404 重新开传、收口被拒（规格 PD-16 到 PD-22、PD-51；设计 10「上传怎么做」）。
 * 三个选择和「队列停了」在 project-docs-upload-choices.test.ts（铁律 8 的 400 行线）。
 */

describe("切片和串行（规格 PD-51）", () => {
  it("拖进来就开始传：开传、一片、收口；第一片落定报一次，收场报一次", async () => {
    const { queue, server, events, idle, file } = harness();
    queue.add([file("a.txt", 5)]);
    expect(queue.items[0]?.status).toBe("uploading");
    await idle();
    expect(server.calls).toEqual(["begin a.txt 5", "append u1 0 5", "finish u1"]);
    expect(queue.items[0]).toMatchObject({ status: "done", sent: 5, failure: null });
    expect(events).toEqual(["first a.txt", "settled a.txt done"]);
  });

  it("20 MiB 按 8 MiB 切三片，偏移依次是 0、8 MiB、16 MiB；每片确认一次行上的进度跟着变", async () => {
    const { queue, server, idle, file } = harness();
    queue.add([file("大.bin", 20 * MIB)]);
    const seen: number[] = [];
    queue.subscribe(() => seen.push(queue.items[0]?.sent ?? -1));
    await idle();
    expect(
      server.calls.filter((call) => call.startsWith("append")).map((call) => call.split(" ")[2]),
    ).toEqual(["0", String(8 * MIB), String(16 * MIB)]);
    // 开传确认 0 字节、之后每片确认一次；收尾那次（置完成）再写一遍同一个数，去掉连着的重复。
    const progressed = seen.filter((value, index) => index === 0 || value !== seen[index - 1]);
    expect(progressed).toEqual([0, 8 * MIB, 16 * MIB, 20 * MIB]);
    expect(server.disk.get("大.bin")).toBe(20 * MIB);
  });

  it("同一时刻只传一个文件：第二个文件的开传排在第一个收口之后", async () => {
    const { queue, server, idle, file } = harness();
    queue.add([file("a.txt", 1), file("b.txt", 2)]);
    await idle();
    expect(server.calls).toEqual([
      "begin a.txt 1",
      "append u1 0 1",
      "finish u1",
      "begin b.txt 2",
      "append u2 0 2",
      "finish u2",
    ]);
  });

  it("0 字节的文件照常发一片空的再收口", async () => {
    const { queue, server, idle, file } = harness();
    queue.add([file("空.txt", 0)]);
    await idle();
    expect(server.calls).toEqual(["begin 空.txt 0", "append u1 0 0", "finish u1"]);
    expect(queue.items[0]?.status).toBe("done");
  });

  it("片的大小可以配", async () => {
    const { queue, server, idle, file } = harness({ chunkBytes: 4 });
    queue.add([file("a.bin", 10)]);
    await idle();
    expect(server.calls.filter((call) => call.startsWith("append"))).toEqual([
      "append u1 0 4",
      "append u1 4 4",
      "append u1 8 2",
    ]);
  });
});

describe("退避重试和放弃（规格 PD-51、PD-21）", () => {
  it("单片失败：间隔 1.5、3 秒各重试一次，第三次成了；行上说第几次重试", async () => {
    const { queue, server, sleeps, idle, file } = harness();
    let attempts = 0;
    const append = server.transport.append;
    const retries: number[] = [];
    server.transport.append = async (...args) => {
      attempts += 1;
      if (attempts <= 2) return { ok: false, failure: NETWORK_FAILURE, details: {} };
      return append(...args);
    };
    queue.add([file("a.txt", 5)]);
    queue.subscribe(() => retries.push(queue.items[0]?.retry ?? -1));
    await idle();
    expect(attempts).toBe(3);
    expect(sleeps).toEqual([1500, 3000]);
    expect(queue.items[0]?.status).toBe("done");
    expect(queue.items[0]?.retry).toBe(0);
    expect(retries).toContain(1);
    expect(retries).toContain(2);
  });

  it("四次都败了放弃：间隔正是 1.5、3、4.5、6 秒，走了放弃、原因常显，后面的文件接着传", async () => {
    const { queue, server, sleeps, events, idle, file } = harness();
    const append = server.transport.append;
    let broken = true;
    server.transport.append = async (...args) =>
      broken ? { ok: false, failure: { ...NETWORK_FAILURE }, details: {} } : append(...args);
    queue.add([file("坏.bin", 5), file("好.bin", 3)]);
    const unsub = queue.subscribe(() => {
      if (queue.items[0]?.status === "failed") broken = false;
    });
    await idle();
    unsub();
    expect(sleeps).toEqual([...RETRY_DELAYS_MS]);
    expect(queue.items[0]).toMatchObject({ status: "failed", sent: 0 });
    expect(queue.items[0]?.failure?.title).toBe("连不上服务器");
    expect(queue.items[1]?.status).toBe("done");
    expect(server.calls.filter((call) => call.startsWith("fail"))).toEqual([
      "fail u1 连不上服务器：重试用尽了，这个文件没有传完。重新拖一次，会从断点接着传。",
    ]);
    expect(events).toEqual(["settled 坏.bin failed", "first 好.bin", "settled 好.bin done"]);
  });

  it("5xx 也重试；4xx 不重试（请求本身的事），按放弃、照服务器的话说", async () => {
    const { queue, server, sleeps, idle, file } = harness();
    const append = server.transport.append;
    let round = 0;
    server.transport.append = async (...args) => {
      round += 1;
      if (round === 1) return fail(503, "internal_error", "服务器内部错误");
      if (round === 2) return fail(413, "project_docs_too_large", "超过了上限 1 字节");
      return append(...args);
    };
    queue.add([file("a.bin", 5)]);
    await idle();
    expect(sleeps).toEqual([1500]);
    expect(queue.items[0]).toMatchObject({ status: "failed" });
    expect(queue.items[0]?.failure).toEqual({ title: "太大了", detail: "超过了上限 1 字节" });
  });

  it("开传就失败（重试用尽）：只标页面这一行，没有记录可放弃", async () => {
    const { queue, server, sleeps, idle, file } = harness();
    server.transport.begin = async () => fail(500, "internal_error");
    queue.add([file("a.bin", 5)]);
    await idle();
    expect(sleeps).toEqual([...RETRY_DELAYS_MS]);
    expect(queue.items[0]?.status).toBe("failed");
    expect(server.calls.filter((call) => call.startsWith("fail"))).toEqual([]);
  });
});

describe("409 回探、404 重新开传、收口被拒（规格 PD-16、设计 10 裁决 2）", () => {
  it("追加回 409：回探盘上的字节数，从那里接着传", async () => {
    const { queue, server, idle, file } = harness();
    const append = server.transport.append;
    server.transport.append = async (...args) => {
      // 别的页签先落了 4 字节：这一片按页面的偏移 0 发过去被拒。
      server.disk.set("a.bin", 4);
      return append(...args);
    };
    queue.add([file("a.bin", 10)]);
    await idle();
    expect(server.calls).toEqual([
      "begin a.bin 10",
      "append u1 0 10",
      "probe a.bin",
      "append u1 4 6",
      "finish u1",
    ]);
    expect(queue.items[0]).toMatchObject({ status: "done", sent: 10 });
  });

  it("追加回 404（这条上传已经结束）：重新开传，续传接着传", async () => {
    const { queue, server, idle, file } = harness();
    server.disk.set("a.bin", 4);
    server.records.set("u1", { path: "a.bin", declared: 10 });
    server.records.set("u2", { path: "a.bin", declared: 10 });
    let appends = 0;
    const append = server.transport.append;
    server.transport.append = async (...args) => {
      appends += 1;
      if (appends > 1) return append(...args);
      server.calls.push(`append ${args[0] ?? ""} ${String(args[1])} ${String(args[2]?.size)}`);
      return fail(404, "project_docs_not_found");
    };
    let begins = 0;
    server.transport.begin = async () => {
      begins += 1;
      server.calls.push("begin a.bin 10");
      return begins === 1
        ? { ok: true, data: { kind: "new", upload: record("u1", "a.bin", 10), offset: 0 } }
        : { ok: true, data: { kind: "resume", upload: record("u2", "a.bin", 10), offset: 4 } };
    };
    queue.add([file("a.bin", 10)]);
    await idle();
    expect(server.calls).toEqual([
      "begin a.bin 10",
      "append u1 0 10",
      "begin a.bin 10",
      "append u2 4 6",
      "finish u2",
    ]);
    expect(queue.items[0]?.status).toBe("done");
  });

  it("收口回 409（盘上比申报的少）：重新开传续传、补传、再收口", async () => {
    const { queue, server, idle, file } = harness();
    const finish = server.transport.finish;
    let finishes = 0;
    server.transport.finish = async (uploadId) => {
      finishes += 1;
      // 盘上被人截短了 3 字节：第一次收口对不上；服务器把记录置失败，按 PD-14 再开传是续传。
      if (finishes === 1) server.disk.set("a.bin", 7);
      return finish(uploadId);
    };
    server.records.set("u1", { path: "a.bin", declared: 10 });
    server.records.set("u2", { path: "a.bin", declared: 10 });
    let begins = 0;
    server.transport.begin = async () => {
      begins += 1;
      server.calls.push("begin a.bin 10");
      return begins === 1
        ? { ok: true, data: { kind: "new", upload: record("u1", "a.bin", 10), offset: 0 } }
        : { ok: true, data: { kind: "resume", upload: record("u2", "a.bin", 10), offset: 7 } };
    };
    queue.add([file("a.bin", 10)]);
    await idle();
    expect(server.calls).toEqual([
      "begin a.bin 10",
      "append u1 0 10",
      "finish u1",
      "begin a.bin 10",
      "append u2 7 3",
      "finish u2",
    ]);
    expect(queue.items[0]?.status).toBe("done");
  });

  it("续传接上的是全部字节：不再发片，直接收口", async () => {
    const { queue, server, idle, file } = harness();
    server.disk.set("a.bin", 10);
    server.records.set("u9", { path: "a.bin", declared: 10 });
    server.transport.begin = async () => {
      server.calls.push("begin a.bin 10");
      return { ok: true, data: { kind: "resume", upload: record("u9", "a.bin", 10), offset: 10 } };
    };
    queue.add([file("a.bin", 10)]);
    await idle();
    expect(server.calls).toEqual(["begin a.bin 10", "finish u9"]);
  });

  it("409 一连三次以上：不再打转，按放弃", async () => {
    const { queue, server, idle, file } = harness();
    server.transport.append = async () => fail(409, "project_docs_offset_mismatch");
    queue.add([file("a.bin", 10)]);
    await idle();
    expect(server.calls.filter((call) => call.startsWith("probe"))).toHaveLength(3);
    expect(queue.items[0]?.status).toBe("failed");
  });
});
