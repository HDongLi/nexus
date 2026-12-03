import { afterEach, describe, expect, it, vi } from "vitest";
import type { UploadTransport } from "./project-docs-upload-transport.ts";

/**
 * 真的传输层（apiTransport）追加一片时交给请求的本体（设计 10「复核之后」N-1：每一片带长度，不许用流；
 * 2026-12-04 独立审查 D-04：此前仓里没有一条用例直接看着这件事，换成流之后类型检查照样绿）。
 * 生成的客户端在建的那一刻抓住全局的 fetch 和 Request，所以先把它们换成记值的桩、清掉模块登记，再重新载入传输层。
 * 平台的 Request 一建出来就把本体变成流，看不到原先交的是什么：这里的桩把构造时收到的 init 原样记下。
 */

/** 记值的 Request：只记地址和 init（本体就是 init.body）。 */
class RecordingRequest {
  readonly url: string;
  readonly init: RequestInit & { duplex?: string };
  constructor(url: string | URL, init?: RequestInit & { duplex?: string }) {
    this.url = String(url);
    this.init = init ?? {};
  }
}

interface Handed {
  url: string;
  init: RequestInit & { duplex?: string };
}

/** 换上桩，重新载入传输层，交回「记下的请求」和追加一片的那个函数。 */
async function transportWithStubs(
  reply: unknown,
): Promise<{ handed: Handed[]; append: UploadTransport["append"] }> {
  const handed: Handed[] = [];
  vi.stubGlobal("Request", RecordingRequest);
  vi.stubGlobal("fetch", async (request: RecordingRequest): Promise<Response> => {
    handed.push({ url: request.url, init: request.init });
    return new Response(JSON.stringify(reply), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  vi.resetModules();
  const { apiTransport } = await import("./project-docs-upload-transport.ts");
  return { handed, append: apiTransport("p-1").append };
}

describe("追加一片交给请求的本体（设计 10「复核之后」N-1）", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("就是 File.slice() 出来的那个 Blob（带长度），不是流；Content-Type 是字节流", async () => {
    const chunk = new Blob([new Uint8Array(8)]);
    const { handed, append } = await transportWithStubs({ size: 8 });
    const outcome = await append("u-1", 8 * 1024 * 1024, chunk, true);
    expect(outcome).toEqual({ ok: true, data: { size: 8 } });
    expect(handed).toHaveLength(1);
    const call = handed[0];
    expect(call?.url).toBe("/api/v1/projects/p-1/docs/uploads/u-1/chunks?offset=8388608&replace=1");
    expect(call?.init.method).toBe("POST");
    expect(call?.init.body).toBe(chunk);
    expect(call?.init.body).toBeInstanceOf(Blob);
    expect(call?.init.body).not.toBeInstanceOf(ReadableStream);
    expect(call?.init.duplex).toBeUndefined();
    expect(new Headers(call?.init.headers).get("content-type")).toBe("application/octet-stream");
  });

  it("不带覆盖旗的那一片：地址里没有 replace，本体还是那一片", async () => {
    const chunk = new Blob([new Uint8Array(3)]);
    const { handed, append } = await transportWithStubs({ size: 8388611 });
    const outcome = await append("u-1", 8 * 1024 * 1024, chunk, false);
    expect(outcome).toEqual({ ok: true, data: { size: 8388611 } });
    expect(handed[0]?.url).toBe("/api/v1/projects/p-1/docs/uploads/u-1/chunks?offset=8388608");
    expect(handed[0]?.init.body).toBe(chunk);
    expect(handed[0]?.init.body).toBeInstanceOf(Blob);
  });
});
