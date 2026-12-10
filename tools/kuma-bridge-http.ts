import http from "node:http";
import https from "node:https";
import {
  parseKumaStatusSnapshot,
  type KumaBridgeIngestEvent,
  type KumaBridgeNodeConfig,
  type KumaFetchErrorKind,
  type KumaNodeObservation,
} from "./kuma-bridge-core.ts";

/**
 * 监控桥免代理直连 HTTP 传输层（2026-12-10 T-0119，设计 3B §1.1）。
 * 每次出站请求创建独立 Agent({ keepAlive: false }) 强制绕过 HTTP_PROXY / HTTPS_PROXY /
 * NODE_USE_ENV_PROXY=1；3xx 重定向跟随次数为 0；响应体硬上限 1 MiB。
 */

const MAX_RESPONSE_BYTES = 1_048_576;

interface HttpJsonResult {
  ok: true;
  status: number;
  body: unknown;
}

interface HttpJsonFailure {
  ok: false;
  errorKind: KumaFetchErrorKind;
  status?: number | undefined;
}

function requestJsonDirect(params: {
  url: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  bodyBuffer?: Buffer | undefined;
  timeoutMs: number;
  maxBytes?: number | undefined;
}): Promise<HttpJsonResult | HttpJsonFailure> {
  const maxBytes = params.maxBytes ?? MAX_RESPONSE_BYTES;
  return new Promise((resolvePromise) => {
    let target: URL;
    try {
      target = new URL(params.url);
    } catch {
      resolvePromise({ ok: false, errorKind: "bad_response" });
      return;
    }
    const transport = target.protocol === "https:" ? https : http;
    const agent = new transport.Agent({ keepAlive: false });
    let settled = false;
    let timedOut = false;

    const finish = (outcome: HttpJsonResult | HttpJsonFailure): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      agent.destroy();
      resolvePromise(outcome);
    };

    const req = transport.request(
      target,
      { method: params.method, headers: params.headers, agent },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          finish({ ok: false, errorKind: "unreachable", status });
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size <= maxBytes) {
            chunks.push(chunk);
            return;
          }
          res.destroy();
          finish({ ok: false, errorKind: "bad_response", status });
        });
        res.on("error", () =>
          finish({ ok: false, errorKind: timedOut ? "timed_out" : "unreachable", status }),
        );
        res.on("end", () => {
          if (status < 200 || status >= 300) {
            finish({ ok: false, errorKind: "bad_response", status });
            return;
          }
          const text = Buffer.concat(chunks).toString("utf8");
          if (text.trim() === "") {
            finish({ ok: true, status, body: null });
            return;
          }
          try {
            finish({ ok: true, status, body: JSON.parse(text) as unknown });
          } catch {
            finish({ ok: false, errorKind: "bad_response", status });
          }
        });
      },
    );

    const timer = setTimeout(() => {
      timedOut = true;
      req.destroy(new Error("timeout"));
    }, params.timeoutMs);
    timer.unref();

    req.on("error", () => finish({ ok: false, errorKind: timedOut ? "timed_out" : "unreachable" }));
    if (params.bodyBuffer !== undefined) req.write(params.bodyBuffer);
    req.end();
  });
}

/** 并发拉取单个生产节点的 Uptime-Kuma 状态页与心跳端点。 */
export async function fetchKumaNodeObservation(
  node: Pick<KumaBridgeNodeConfig, "baseUrl" | "slug">,
  timeoutMs: number,
): Promise<KumaNodeObservation> {
  const base = node.baseUrl.replace(/\/+$/, "");
  const encodedSlug = encodeURIComponent(node.slug);
  const headers = { accept: "application/json" };

  const [pageRes, hbRes] = await Promise.all([
    requestJsonDirect({
      url: `${base}/api/status-page/${encodedSlug}`,
      method: "GET",
      headers,
      timeoutMs,
    }),
    requestJsonDirect({
      url: `${base}/api/status-page/heartbeat/${encodedSlug}`,
      method: "GET",
      headers,
      timeoutMs,
    }),
  ]);

  if (!pageRes.ok) return { reachable: false, errorKind: pageRes.errorKind };
  if (!hbRes.ok) return { reachable: false, errorKind: hbRes.errorKind };

  const monitors = parseKumaStatusSnapshot(pageRes.body, hbRes.body);
  if (monitors === null) return { reachable: false, errorKind: "bad_response" };
  return { reachable: true, monitors };
}

/** 向同机 Dev 的 R223 入口（POST /api/event）推送单条 UTF-8 人话遥测事件。 */
export async function postLiteratureIngestEvent(params: {
  ingestUrl: string;
  bearerToken: string;
  event: KumaBridgeIngestEvent;
  timeoutMs: number;
}): Promise<
  | { ok: true; status: number }
  | { ok: false; status?: number | undefined; errorKind: KumaFetchErrorKind }
> {
  const payload = Buffer.from(JSON.stringify(params.event), "utf8");
  const res = await requestJsonDirect({
    url: params.ingestUrl,
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json; charset=utf-8",
      "content-length": String(payload.byteLength),
      authorization: `Bearer ${params.bearerToken}`,
    },
    bodyBuffer: payload,
    timeoutMs: params.timeoutMs,
  });
  if (!res.ok) return { ok: false, errorKind: res.errorKind, status: res.status };
  return { ok: true, status: res.status };
}
