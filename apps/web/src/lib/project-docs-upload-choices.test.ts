import { describe, expect, it } from "vitest";
import { fail, harness } from "./project-docs-fake-server.ts";

/**
 * 上传队列：重名的三个选择、全部三钮、队列停了（规格 PD-24、PD-52；设计 10「三个选择」）。
 * 切片、重试、回探在 project-docs-upload.test.ts（铁律 8 的 400 行线）。
 */

const first = <T>(items: readonly T[]): T => {
  const item = items[0];
  if (item === undefined) throw new Error("清单是空的");
  return item;
};

describe("重名的三个选择（规格 PD-24、PD-52）", () => {
  it("开传回冲突：那一行停在等选择，盘上不动，一片都不发；等选择的行数是 1", async () => {
    const { queue, server, idle, file } = harness();
    server.disk.set("报.pdf", 3);
    queue.add([file("报.pdf", 5)]);
    await idle();
    expect(queue.items[0]).toMatchObject({ status: "waiting", existing: 3, sent: 0 });
    expect(queue.pendingChoices()).toBe(1);
    expect(server.calls).toEqual(["begin 报.pdf 5"]);
    expect(server.disk.get("报.pdf")).toBe(3);
  });

  it("跳过：标「已存在，跳过」，什么都不发", async () => {
    const { queue, server, idle, file } = harness();
    server.disk.set("报.pdf", 3);
    queue.add([file("报.pdf", 5)]);
    await idle();
    await queue.choose(first(queue.items).id, "skip");
    expect(queue.items[0]?.status).toBe("skipped");
    expect(queue.pendingChoices()).toBe(0);
    expect(server.calls).toEqual(["begin 报.pdf 5"]);
  });

  it("覆盖：带覆盖旗重新开传，第一片截断（replace、offset 0），传完盘上是纯的新内容", async () => {
    const { queue, server, idle, file } = harness();
    server.disk.set("报.pdf", 3);
    queue.add([file("报.pdf", 5)]);
    await idle();
    await queue.choose(first(queue.items).id, "overwrite");
    await idle();
    // 冲突那一次没开记录，所以覆盖开的是 u1。
    expect(server.calls).toEqual([
      "begin 报.pdf 5",
      "begin 报.pdf 5 overwrite",
      "append u1 0 5 replace",
      "finish u1",
    ]);
    expect(queue.items[0]).toMatchObject({ status: "done", sent: 5, overwrite: false });
    expect(server.disk.get("报.pdf")).toBe(5);
  });

  it("覆盖一个 0 字节的文件也发那一片空的：旧的照样被截掉", async () => {
    const { queue, server, idle, file } = harness();
    server.disk.set("报.pdf", 19);
    queue.add([file("报.pdf", 0)]);
    await idle();
    await queue.choose(first(queue.items).id, "overwrite");
    await idle();
    expect(server.calls).toEqual([
      "begin 报.pdf 0",
      "begin 报.pdf 0 overwrite",
      "append u1 0 0 replace",
      "finish u1",
    ]);
    expect(server.disk.get("报.pdf")).toBe(0);
  });

  it("保留两者：逐个探测找空名（串行），改用它从头传，原文件不动；文件夹占着的名字也算占着", async () => {
    const { queue, server, idle, file } = harness();
    server.disk.set("报.pdf", 3);
    server.disk.set("报 (1).pdf", 7);
    const probe = server.transport.probe;
    server.transport.probe = async (path) => {
      if (path !== "报 (2).pdf") return probe(path);
      server.calls.push(`probe ${path}`);
      return fail(400, "project_docs_path_invalid");
    };
    queue.add([file("报.pdf", 5)]);
    await idle();
    await queue.choose(first(queue.items).id, "keep");
    await idle();
    expect(server.calls).toEqual([
      "begin 报.pdf 5",
      "probe 报 (1).pdf",
      "probe 报 (2).pdf",
      "probe 报 (3).pdf",
      "begin 报 (3).pdf 5",
      "append u1 0 5",
      "finish u1",
    ]);
    expect(queue.items[0]).toMatchObject({ status: "done", path: "报 (3).pdf" });
    expect(server.disk.get("报.pdf")).toBe(3);
    expect(server.disk.get("报 (3).pdf")).toBe(5);
  });

  it("保留两者在子文件夹里：候选名只换最后一段", async () => {
    const { queue, server, idle, file } = harness();
    server.disk.set("资料包/说明.md", 1);
    queue.add([file("资料包/说明.md", 2)]);
    await idle();
    await queue.choose(first(queue.items).id, "keep");
    await idle();
    expect(queue.items[0]?.path).toBe("资料包/说明 (1).md");
  });

  it("探测自己失败了（不是「路径不对」，也不值得重试的）：原因常显在那一行，行留在待选，可以再点", async () => {
    const { queue, server, idle, file } = harness();
    server.disk.set("报.pdf", 3);
    let probes = 0;
    const probe = server.transport.probe;
    server.transport.probe = async (path) => {
      probes += 1;
      // 第一次探测工程回 404（比如工程刚被删了）：4xx 不重试，直接说。
      return probes === 1 ? fail(404, "not_found") : probe(path);
    };
    queue.add([file("报.pdf", 5)]);
    await idle();
    await queue.choose(first(queue.items).id, "keep");
    expect(probes).toBe(1);
    expect(queue.items[0]).toMatchObject({ status: "waiting" });
    expect(queue.items[0]?.failure?.title).toBe("找不到");
    await queue.choose(first(queue.items).id, "keep");
    await idle();
    expect(queue.items[0]).toMatchObject({ status: "done", path: "报 (1).pdf", failure: null });
  });

  it("999 个名字都占着：这一行留在待选，说一句；探测确实是一个一个来的", async () => {
    const { queue, server, idle, file } = harness();
    server.disk.set("报.pdf", 3);
    let active = 0;
    let most = 0;
    let probes = 0;
    server.transport.probe = async () => {
      probes += 1;
      active += 1;
      most = Math.max(most, active);
      // 让出一拍：并发的话另一个探测会在这期间进来，active 就到 2。
      await Promise.resolve();
      active -= 1;
      return { ok: true, data: { size: 1 } };
    };
    queue.add([file("报.pdf", 5)]);
    await idle();
    await queue.choose(first(queue.items).id, "keep");
    expect(most).toBe(1);
    expect(queue.items[0]).toMatchObject({ status: "waiting", path: "报.pdf" });
    expect(queue.items[0]?.note).toContain("999");
    expect(probes).toBe(999);
  });

  it("「全部保留两者」：两行逐行探名字、不并发；「全部覆盖」「全部跳过」对每一行做同一件事", async () => {
    const { queue, server, idle, file } = harness();
    server.disk.set("甲.txt", 1);
    server.disk.set("乙.txt", 1);
    let active = 0;
    let most = 0;
    const probe = server.transport.probe;
    server.transport.probe = async (path) => {
      active += 1;
      most = Math.max(most, active);
      await Promise.resolve();
      active -= 1;
      return probe(path);
    };
    queue.add([file("甲.txt", 2), file("乙.txt", 2)]);
    await idle();
    expect(queue.pendingChoices()).toBe(2);
    await queue.chooseAll("keep");
    await idle();
    expect(most).toBe(1);
    expect(queue.items.map((item) => [item.path, item.status])).toEqual([
      ["甲 (1).txt", "done"],
      ["乙 (1).txt", "done"],
    ]);
    expect(server.disk.get("甲.txt")).toBe(1);
  });

  it("「全部覆盖」只动等选择的行；「全部跳过」把每一行标成跳过", async () => {
    const { queue, server, idle, file } = harness();
    server.disk.set("甲.txt", 1);
    server.disk.set("乙.txt", 1);
    queue.add([file("甲.txt", 2), file("乙.txt", 2), file("丙.txt", 2)]);
    await idle();
    expect(queue.items[2]?.status).toBe("done");
    await queue.chooseAll("skip");
    expect(queue.items.map((item) => item.status)).toEqual(["skipped", "skipped", "done"]);
    server.disk.set("丁.txt", 9);
    queue.add([file("丁.txt", 4)]);
    await idle();
    await queue.chooseAll("overwrite");
    await idle();
    expect(server.calls.filter((call) => call.endsWith(" overwrite"))).toEqual([
      "begin 丁.txt 4 overwrite",
    ]);
    expect(queue.items[3]).toMatchObject({ status: "done", path: "丁.txt" });
  });

  it("保留两者探名字的那一会儿：行上标着在找空名字，别的选择不受理——这时点了跳过，这一行照样按保留两者传（2026-12-04 审查 D-02）", async () => {
    const { queue, server, idle, file } = harness();
    server.disk.set("报.pdf", 3);
    let release: () => void = () => undefined;
    let hanging: () => void = () => undefined;
    const hangingNow = new Promise<void>((resolve) => {
      hanging = resolve;
    });
    const probe = server.transport.probe;
    let probes = 0;
    server.transport.probe = async (path) => {
      probes += 1;
      hanging();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return probe(path);
    };
    queue.add([file("报.pdf", 5)]);
    await idle();
    const id = first(queue.items).id;
    const choosing = queue.choose(id, "keep");
    await hangingNow;
    // 探测挂在半路：行仍是等选择，标着在找空名字；这时点跳过、点覆盖都不受理。
    const probingFlag = queue.items[0]?.probing;
    await queue.choose(id, "skip");
    expect(queue.items[0]?.status).toBe("waiting");
    await queue.choose(id, "overwrite");
    expect(queue.items[0]?.status).toBe("waiting");
    expect(probes).toBe(1);
    expect(server.calls).toEqual(["begin 报.pdf 5"]);
    expect(probingFlag).toBe(true);
    release();
    await choosing;
    await idle();
    expect(queue.items[0]).toMatchObject({ status: "done", path: "报 (1).pdf", probing: false });
    expect(server.calls).toEqual([
      "begin 报.pdf 5",
      "probe 报 (1).pdf",
      "begin 报 (1).pdf 5",
      "append u1 0 5",
      "finish u1",
    ]);
    expect(server.disk.get("报.pdf")).toBe(3);
    expect(server.disk.get("报 (1).pdf")).toBe(5);
  });

  it("探测挂着的那一会儿页面走了（stop）：探测回来也不接着改路径、不传", async () => {
    const { queue, server, idle, settle, file } = harness();
    server.disk.set("报.pdf", 3);
    let release: () => void = () => undefined;
    let hanging: () => void = () => undefined;
    const hangingNow = new Promise<void>((resolve) => {
      hanging = resolve;
    });
    const probe = server.transport.probe;
    server.transport.probe = async (path) => {
      hanging();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return probe(path);
    };
    queue.add([file("报.pdf", 5)]);
    await idle();
    const choosing = queue.choose(first(queue.items).id, "keep");
    await hangingNow;
    queue.stop();
    release();
    await choosing;
    await settle();
    expect(queue.items[0]).toMatchObject({ status: "waiting", path: "报.pdf" });
    expect(server.calls).toEqual(["begin 报.pdf 5", "probe 报 (1).pdf"]);
  });
});

describe("队列停了", () => {
  it("会话没了（401）：通知页面，之后不再发任何请求", async () => {
    const expired: string[] = [];
    const { queue, server, settle, file } = harness({
      onSessionExpired: () => expired.push("yes"),
    });
    server.transport.append = async (uploadId, offset) => {
      server.calls.push(`append ${uploadId} ${String(offset)} 5`);
      return fail(401, "auth_required");
    };
    queue.add([file("a.bin", 5), file("b.bin", 5)]);
    await settle();
    expect(expired).toEqual(["yes"]);
    expect(server.calls).toEqual(["begin a.bin 5", "append u1 0 5"]);
  });

  it("页面走了（stop）：在途的那一片回来了也不接着收口", async () => {
    const { queue, server, events, settle, file } = harness();
    let release: () => void = () => undefined;
    let hanging: () => void = () => undefined;
    const hangingNow = new Promise<void>((resolve) => {
      hanging = resolve;
    });
    const append = server.transport.append;
    server.transport.append = async (...args) => {
      hanging();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return append(...args);
    };
    queue.add([file("a.bin", 5)]);
    await hangingNow;
    // 那一片挂在半路：此刻走。之后它回来了也不收口、不报收场（页面已经走了，没人听）。
    queue.stop();
    release();
    await settle();
    expect(server.calls).toEqual(["begin a.bin 5", "append u1 0 5"]);
    expect(events).toEqual([]);
  });
});
