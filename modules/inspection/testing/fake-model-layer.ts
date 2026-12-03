import http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * 假模型层（规格「几样通用做法」，设计 12「文件怎么分」的 testing/，2026-12-03 T-0095）：仓里的一个小服务，
 * 说 OpenAI 兼容的两个端点（列出模型、问答），记下收到的每个请求（方法、路径、头、体——断言用，不进任何日志）。
 * 探活和问答各自可以编排回答：正常回一个置信度（flag 回 0.9、low 回 0.5）、回不合法的东西（garbage）、立刻拒绝（refuse）、挂起（hang）。
 *
 * 集成测试在进程内起它（`startFakeModelLayer()`）；端到端当独立进程起：
 * `node modules/inspection/testing/fake-model-layer.ts`，端口取环境变量 FAKE_MODEL_PORT（不给就是随机），
 * 探活回在线、问答回 0.9，标准输出第一行是 `listening <端口>`。
 * 只 import Node 的内建模块，调用一律异步（闸 blocking 扫 modules 下的非测试文件，本文件也在巡查范围内）。
 */

export type FakeBehavior = "flag" | "low" | "garbage" | "refuse" | "hang";

export interface FakeModelOptions {
  /** 问答的编排，缺省 flag（回 0.9）。 */
  behavior?: FakeBehavior;
  /** 探活回的状态码，缺省 200。 */
  probeStatus?: number;
  /** 探活挂起不回（验探活的超时）。 */
  probeHang?: boolean;
  /** 自报的引擎名和模型名。 */
  backend?: string;
  model?: string;
  /** 期望的凭据：给了就核对 Authorization 头，不对回 401。 */
  credential?: string | undefined;
  /** flag 这种编排回的置信度，缺省 0.9。 */
  confidence?: number;
  /** 监听的端口，缺省 0（系统随便给一个空闲的）。 */
  port?: number;
}

export interface FakeRequest {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  /** 原样的请求体（没有就是空串）。 */
  body: string;
}

export interface FakeModelLayer {
  /** 基址，形如 http://127.0.0.1:<端口>。 */
  readonly url: string;
  /** 收到的每个请求，按到达次序。 */
  readonly requests: FakeRequest[];
  /** 换问答的编排（挂起中的那几条要 release() 才回）。 */
  set(behavior: FakeBehavior): void;
  probeCalls(): number;
  askCalls(): number;
  /** 让挂起的问答全部按此刻的编排回话（hang 换成别的之后调它）。 */
  release(): void;
  close(): Promise<void>;
}

const CONTENTS: Record<Exclude<FakeBehavior, "refuse" | "hang">, (confidence: number) => string> = {
  flag: (confidence) => JSON.stringify({ confidence }),
  low: () => JSON.stringify({ confidence: 0.5 }),
  garbage: () => "看过了，没什么问题。",
};

export async function startFakeModelLayer(options: FakeModelOptions = {}): Promise<FakeModelLayer> {
  const state = {
    behavior: (options.behavior ?? "flag") as FakeBehavior,
    probeStatus: options.probeStatus ?? 200,
    probeHang: options.probeHang ?? false,
    backend: options.backend ?? "fake-engine",
    model: options.model ?? "fake-model",
    credential: options.credential,
    confidence: options.confidence ?? 0.9,
  };
  const requests: FakeRequest[] = [];
  let probes = 0;
  let asks = 0;
  /** 挂起中的问答：release() 时按那时的编排回。 */
  const hanging = new Set<http.ServerResponse>();

  const reply = (res: http.ServerResponse, status: number, body: string): void => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(body);
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const record: FakeRequest = {
        method: req.method ?? "",
        path: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      requests.push(record);
      if (
        state.credential !== undefined &&
        record.headers.authorization !== `Bearer ${state.credential}`
      ) {
        reply(res, 401, JSON.stringify({ error: "bad credential" }));
        return;
      }
      if (req.method === "GET" && req.url === "/v1/models") {
        probes += 1;
        if (state.probeHang) return;
        reply(
          res,
          state.probeStatus,
          JSON.stringify({ data: [{ id: state.model, owned_by: state.backend }] }),
        );
        return;
      }
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        asks += 1;
        if (state.behavior === "refuse") {
          // 立刻拒绝：连接当场断开（客户机看到的是连接被重置）。
          res.destroy();
          return;
        }
        if (state.behavior === "hang") {
          hanging.add(res);
          return;
        }
        answer(res);
        return;
      }
      reply(res, 404, JSON.stringify({ error: "not found" }));
    });
  });

  function answer(res: http.ServerResponse): void {
    const content =
      state.behavior === "refuse" || state.behavior === "hang"
        ? CONTENTS.flag(state.confidence)
        : CONTENTS[state.behavior](state.confidence);
    reply(res, 200, JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }));
  }

  await new Promise<void>((resolve) =>
    server.listen(options.port ?? 0, "127.0.0.1", () => resolve()),
  );
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(port)}`,
    requests,
    set(behavior) {
      state.behavior = behavior;
    },
    probeCalls: () => probes,
    askCalls: () => asks,
    release() {
      for (const res of hanging) answer(res);
      hanging.clear();
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** 当独立进程起（端到端）：`FAKE_MODEL_PORT` 给端口，不给随机；探活回在线、问答回 0.9。标准输出一行 `listening <端口>`。 */
async function main(): Promise<void> {
  const fake = await startFakeModelLayer({
    backend: "fake-engine",
    model: "fake-model",
    port: Number(process.env.FAKE_MODEL_PORT ?? "0"),
  });
  process.stdout.write(`listening ${new URL(fake.url).port}\n`);
}

if (import.meta.main) void main();
