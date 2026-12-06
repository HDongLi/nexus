import { Hono } from "hono";
import type { AppEnv } from "@nexus/http-kit";
import { describe, expect, it } from "vitest";
import {
  compatDrainOnReject,
  DEFAULT_PROJECT_DOCS_DRAIN_MAX_BYTES,
  drainBody,
  drainOnReject,
  parseContentLength,
  projectDocsChunkDrainOnReject,
} from "./compat-drain.ts";

/** 造一条按块吐出的 Web ReadableStream，并记录读走了多少字节、是否被 cancel。 */
function trackedStream(
  chunks: readonly Uint8Array[],
  opts: { stallAfter?: number; failAfter?: number } = {},
) {
  let index = 0;
  let readBytes = 0;
  let canceled = false;
  let finished = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller): Promise<void> | undefined {
        if (opts.failAfter !== undefined && index >= opts.failAfter) {
          controller.error(new Error("模拟客户端断连"));
          return undefined;
        }
        if (opts.stallAfter !== undefined && index >= opts.stallAfter) {
          return new Promise<void>(() => undefined);
        }
        if (index >= chunks.length) {
          finished = true;
          controller.close();
          return undefined;
        }
        const next = chunks[index];
        index += 1;
        if (next !== undefined) {
          readBytes += next.byteLength;
          controller.enqueue(next);
        }
        return undefined;
      },
      cancel() {
        canceled = true;
      },
    },
    // highWaterMark: 0 避免构造流时预拉第一块，精确验证有没有被真正读取。
    new CountQueuingStrategy({ highWaterMark: 0 }),
  );
  return {
    stream,
    stats: () => ({ readBytes, canceled, finished }),
  };
}

describe("parseContentLength", () => {
  it("解析非负整数，拒绝空串、负数、小数与杂字符", () => {
    expect(parseContentLength("0")).toBe(0);
    expect(parseContentLength(" 1048576 ")).toBe(1048576);
    expect(parseContentLength(undefined)).toBeUndefined();
    expect(parseContentLength("")).toBeUndefined();
    expect(parseContentLength("-1")).toBeUndefined();
    expect(parseContentLength("12.5")).toBeUndefined();
    expect(parseContentLength("100abc")).toBeUndefined();
  });
});

describe("drainBody", () => {
  it("null 流与已锁流直接跳过", async () => {
    expect(await drainBody(null)).toEqual({ drained: true, bytes: 0, stoppedBy: "skipped" });
    const { stream } = trackedStream([new Uint8Array(8)]);
    const reader = stream.getReader();
    try {
      expect(await drainBody(stream)).toEqual({ drained: false, bytes: 0, stoppedBy: "skipped" });
    } finally {
      reader.releaseLock();
    }
  });

  it("在上限内把流读完并丢弃", async () => {
    const { stream, stats } = trackedStream([new Uint8Array(1024), new Uint8Array(2048)]);
    const outcome = await drainBody(stream, { maxBytes: 4096, timeoutMs: 1000 });
    expect(outcome).toEqual({ drained: true, bytes: 3072, stoppedBy: "eof" });
    expect(stats()).toEqual({ readBytes: 3072, canceled: false, finished: true });
  });

  it("超过 maxBytes 时立即取消流并停止", async () => {
    const { stream, stats } = trackedStream([
      new Uint8Array(1000),
      new Uint8Array(1000),
      new Uint8Array(1000),
    ]);
    const outcome = await drainBody(stream, { maxBytes: 1500, timeoutMs: 1000 });
    expect(outcome).toEqual({ drained: false, bytes: 2000, stoppedBy: "max_bytes" });
    expect(stats().canceled).toBe(true);
    expect(stats().finished).toBe(false);
  });

  it("对端卡死超过 timeoutMs 时立即收场", async () => {
    const { stream, stats } = trackedStream([new Uint8Array(64)], { stallAfter: 1 });
    const started = performance.now();
    const outcome = await drainBody(stream, { maxBytes: 4096, timeoutMs: 40 });
    expect(outcome).toEqual({ drained: false, bytes: 64, stoppedBy: "timeout" });
    expect(performance.now() - started).toBeLessThan(500);
    expect(stats().canceled).toBe(true);
  });

  it("流读途中报错时不抛出，由外层照常回原 4xx", async () => {
    const { stream } = trackedStream([new Uint8Array(64)], { failAfter: 1 });
    const outcome = await drainBody(stream, { maxBytes: 4096, timeoutMs: 1000 });
    expect(outcome).toEqual({ drained: false, bytes: 64, stoppedBy: "error" });
  });
});

describe("compatDrainOnReject 中间件（T-0112）", () => {
  function makeApp(maxBytes = 4096) {
    const app = new Hono<AppEnv>();
    for (const path of ["/api/datajobs", "/api/datajobs/chunk", "/api/other"]) {
      app.use(path, compatDrainOnReject({ maxBytes, timeoutMs: 1000 }));
    }
    app.post("/api/datajobs", (c) => c.json({ ok: false }, 400));
    app.post("/api/datajobs/chunk", (c) => {
      const mode = c.req.query("mode");
      if (mode === "ok") return c.json({ ok: true }, 200);
      if (mode === "500") return c.json({ ok: false }, 500);
      return c.json({ error: { code: "data_jobs_chunk_offset_mismatch" } }, 409);
    });
    app.get("/api/datajobs/chunk", (c) => c.json({ ok: false }, 404));
    app.post("/api/other", (c) => c.json({ ok: false }, 400));
    return app;
  }

  function streamRequest(
    path: string,
    stream: ReadableStream<Uint8Array>,
    headers: Record<string, string> = {},
  ) {
    return new Request(`http://127.0.0.1${path}`, {
      method: "POST",
      headers,
      body: stream,
      // Node Request 接受 ReadableStream 需要显式 duplex。
      duplex: "half",
    } as RequestInit);
  }

  it("POST /api/datajobs 与 /api/datajobs/chunk 回 4xx 时排空未读正文", async () => {
    const app = makeApp();
    const s1 = trackedStream([new Uint8Array(512), new Uint8Array(512)]);
    const r1 = await app.fetch(streamRequest("/api/datajobs/chunk", s1.stream));
    expect(r1.status).toBe(409);
    expect(s1.stats()).toEqual({ readBytes: 1024, canceled: false, finished: true });

    const s2 = trackedStream([new Uint8Array(768)]);
    const r2 = await app.fetch(streamRequest("/api/datajobs", s2.stream));
    expect(r2.status).toBe(400);
    expect(s2.stats()).toEqual({ readBytes: 768, canceled: false, finished: true });
  });

  it("明确申报 Content-Length 超过上限时不白排，也不触发 c.req.raw.body / bodyUsed 惰性构造", async () => {
    const app = makeApp(1024);
    const s = trackedStream([new Uint8Array(512)]);
    const req = streamRequest("/api/datajobs", s.stream, { "content-length": "999999999" });
    let bodyTouched = false;
    let bodyUsedTouched = false;
    Object.defineProperty(req, "body", {
      get() {
        bodyTouched = true;
        return s.stream;
      },
    });
    Object.defineProperty(req, "bodyUsed", {
      get() {
        bodyUsedTouched = true;
        return false;
      },
    });
    const r = await app.fetch(req);
    expect(r.status).toBe(400);
    expect(bodyTouched).toBe(false);
    expect(bodyUsedTouched).toBe(false);
    expect(s.stats().readBytes).toBe(0);
  });

  it("200、500 或非兼容面写路由不触发排空", async () => {
    const app = makeApp();
    const sOk = trackedStream([new Uint8Array(256)]);
    expect((await app.fetch(streamRequest("/api/datajobs/chunk?mode=ok", sOk.stream))).status).toBe(
      200,
    );
    expect(sOk.stats().readBytes).toBe(0);

    const s500 = trackedStream([new Uint8Array(256)]);
    expect(
      (await app.fetch(streamRequest("/api/datajobs/chunk?mode=500", s500.stream))).status,
    ).toBe(500);
    expect(s500.stats().readBytes).toBe(0);

    const sOther = trackedStream([new Uint8Array(256)]);
    expect((await app.fetch(streamRequest("/api/other", sOther.stream))).status).toBe(400);
    expect(sOther.stats().readBytes).toBe(0);
  });
});

describe("projectDocsChunkDrainOnReject 与通用 drainOnReject（2026-12-06 design-10 遗留 a）", () => {
  const CHUNK_PATH =
    "/api/v1/projects/00000000-0000-4000-8000-000000000001/docs/uploads/00000000-0000-4000-8000-000000000002/chunks";
  const FINISH_PATH =
    "/api/v1/projects/00000000-0000-4000-8000-000000000001/docs/uploads/00000000-0000-4000-8000-000000000002/finish";

  function makeDocsApp(maxBytes = 4096) {
    const app = new Hono<AppEnv>();
    app.use("*", projectDocsChunkDrainOnReject({ maxBytes, timeoutMs: 1000 }));
    app.post("/api/v1/projects/:projectId/docs/uploads/:uploadId/chunks", (c) => {
      const status = Number(c.req.query("status") ?? "409");
      return c.json({ ok: status < 400 }, status as 200 | 400 | 404 | 409 | 413 | 500);
    });
    app.put("/api/v1/projects/:projectId/docs/uploads/:uploadId/chunks", (c) =>
      c.json({ ok: false }, 409),
    );
    app.post("/api/v1/projects/:projectId/docs/uploads/:uploadId/finish", (c) =>
      c.json({ ok: false }, 409),
    );
    return app;
  }

  function makeStreamReq(
    method: string,
    path: string,
    stream: ReadableStream<Uint8Array>,
    headers: Record<string, string> = {},
  ) {
    return new Request(`http://127.0.0.1${path}`, {
      method,
      headers,
      body: stream,
      duplex: "half",
    } as RequestInit);
  }

  it("缺省排空上限覆盖 8 MiB 分片（9 MiB）", () => {
    expect(DEFAULT_PROJECT_DOCS_DRAIN_MAX_BYTES).toBe(9 * 1024 * 1024);
  });

  it("POST 工程文档分片回 409 / 400 / 404 时排空未读正文；回 413 不排空（守住 PD-18 快门）", async () => {
    const app = makeDocsApp();
    for (const status of [409, 400, 404]) {
      const s = trackedStream([new Uint8Array(512), new Uint8Array(512)]);
      const r = await app.fetch(makeStreamReq("POST", `${CHUNK_PATH}?status=${status}`, s.stream));
      expect(r.status, String(status)).toBe(status);
      expect(s.stats(), String(status)).toEqual({
        readBytes: 1024,
        canceled: false,
        finished: true,
      });
    }
    const s413 = trackedStream([new Uint8Array(512)]);
    const req413 = makeStreamReq("POST", `${CHUNK_PATH}?status=413`, s413.stream, {
      "content-length": "512",
    });
    let bodyTouched = false;
    Object.defineProperty(req413, "body", {
      get() {
        bodyTouched = true;
        return s413.stream;
      },
    });
    const r413 = await app.fetch(req413);
    expect(r413.status).toBe(413);
    expect(bodyTouched).toBe(false);
    expect(s413.stats().readBytes).toBe(0);
  });

  it("申报 Content-Length 超上限时不碰 c.req.raw.body / bodyUsed；200、500、非 POST、非 chunks 路径不排空", async () => {
    const app = makeDocsApp(1024);
    const sOver = trackedStream([new Uint8Array(512)]);
    const reqOver = makeStreamReq("POST", CHUNK_PATH, sOver.stream, {
      "content-length": "2048",
    });
    let bodyTouched = false;
    let bodyUsedTouched = false;
    Object.defineProperty(reqOver, "body", {
      get() {
        bodyTouched = true;
        return sOver.stream;
      },
    });
    Object.defineProperty(reqOver, "bodyUsed", {
      get() {
        bodyUsedTouched = true;
        return false;
      },
    });
    expect((await app.fetch(reqOver)).status).toBe(409);
    expect(bodyTouched).toBe(false);
    expect(bodyUsedTouched).toBe(false);
    expect(sOver.stats().readBytes).toBe(0);

    for (const [label, method, path] of [
      ["200", "POST", `${CHUNK_PATH}?status=200`],
      ["500", "POST", `${CHUNK_PATH}?status=500`],
      ["PUT", "PUT", CHUNK_PATH],
      ["finish", "POST", FINISH_PATH],
    ] as const) {
      const s = trackedStream([new Uint8Array(256)]);
      await app.fetch(makeStreamReq(method, path, s.stream));
      expect(s.stats().readBytes, label).toBe(0);
    }
  });

  it("通用 drainOnReject 按自定义方法、路径和 skipStatuses 工作", async () => {
    const app = new Hono<AppEnv>();
    app.use(
      "*",
      drainOnReject({
        methods: ["PUT"],
        matchPath: (path) => path === "/custom/upload",
        skipStatuses: [422],
        maxBytes: 2048,
        timeoutMs: 1000,
      }),
    );
    app.put("/custom/upload", (c) =>
      c.json({ ok: false }, Number(c.req.query("s") ?? "409") as 409 | 422),
    );
    const s409 = trackedStream([new Uint8Array(300)]);
    expect(
      (await app.fetch(makeStreamReq("PUT", "/custom/upload?s=409", s409.stream))).status,
    ).toBe(409);
    expect(s409.stats().readBytes).toBe(300);

    const s422 = trackedStream([new Uint8Array(300)]);
    expect(
      (await app.fetch(makeStreamReq("PUT", "/custom/upload?s=422", s422.stream))).status,
    ).toBe(422);
    expect(s422.stats().readBytes).toBe(0);
  });
});
