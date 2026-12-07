import http from "node:http";
import type { UptimeMonitorItemShape } from "../schemas.ts";
import {
  summarizeMonitors,
  UptimeMonitorError,
  type UptimeMonitorAdapter,
  type UptimeMonitorErrorKind,
  type UptimeSnapshot,
} from "../uptime-monitor.ts";

/**
 * 外部存活监控测试假件（设计 P6 §1.4、§3.2）：
 * 1. createFakeUptimeMonitor：内存适配器，供单测与集成测试直接控制返回与故障；
 * 2. startFakeKumaServer：本地真实 node:http 假 Uptime-Kuma 状态页服务端，支持动态开关故障、超时与超大体。
 */

export interface FakeUptimeMonitor {
  adapter: UptimeMonitorAdapter;
  calls: number;
  monitors: UptimeMonitorItemShape[];
  failKind: UptimeMonitorErrorKind | null;
  delayMs: number;
}

export function createFakeUptimeMonitor(
  initial: UptimeMonitorItemShape[] = [],
  provider = "uptime-kuma",
): FakeUptimeMonitor {
  const fake: FakeUptimeMonitor = {
    calls: 0,
    monitors: [...initial],
    failKind: null,
    delayMs: 0,
    adapter: {
      provider,
      async fetch(signal): Promise<UptimeSnapshot> {
        fake.calls += 1;
        if (signal?.aborted === true) throw new UptimeMonitorError("aborted", "已中止");
        if (fake.delayMs > 0) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, fake.delayMs);
            signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                reject(new UptimeMonitorError("aborted", "已中止"));
              },
              { once: true },
            );
          });
        }
        if (fake.failKind !== null) {
          throw new UptimeMonitorError(fake.failKind, "模拟监控故障");
        }
        return { monitors: [...fake.monitors], summary: summarizeMonitors(fake.monitors) };
      },
    },
  };
  return fake;
}

export interface FakeKumaServerOptions {
  slug?: string;
  statusPage?: unknown;
  heartbeat?: unknown;
}

export interface FakeKumaServer {
  url: string;
  requests: string[];
  statusPage: unknown;
  heartbeat: unknown;
  mode: "ok" | "error_500" | "redirect" | "hang" | "oversized" | "malformed";
  close(): Promise<void>;
}

const DEFAULT_STATUS_PAGE = {
  publicGroupList: [
    {
      name: "核心服务",
      monitorList: [
        { id: 1, name: "生产门户" },
        { id: 2, name: "认证网关" },
      ],
    },
  ],
};

const DEFAULT_HEARTBEAT = {
  heartbeatList: {
    "1": [{ status: 1, ping: 14.2, time: "2026-12-07 10:00:00.000" }],
    "2": [{ status: 0, ping: null, time: "2026-12-07 10:00:05.000" }],
  },
  uptimeList: {
    "1_24": 0.9998,
    "2_24": 0.875,
  },
};

export async function startFakeKumaServer(
  options: FakeKumaServerOptions = {},
): Promise<FakeKumaServer> {
  const slug = options.slug ?? "prod";
  const requests: string[] = [];
  const state: FakeKumaServer = {
    url: "",
    requests,
    statusPage: options.statusPage ?? DEFAULT_STATUS_PAGE,
    heartbeat: options.heartbeat ?? DEFAULT_HEARTBEAT,
    mode: "ok",
    close: async () => undefined,
  };

  const server = http.createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    requests.push(path);

    if (state.mode === "hang") return;
    if (state.mode === "redirect") {
      res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data" });
      res.end();
      return;
    }
    if (state.mode === "error_500") {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("internal upstream failure at http://10.99.88.77:3001/secret");
      return;
    }
    if (state.mode === "malformed") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{broken-json");
      return;
    }
    if (state.mode === "oversized") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(`{"padding":"${"a".repeat(1_200_000)}"}`);
      return;
    }

    if (path === `/api/status-page/${slug}`) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(state.statusPage));
      return;
    }
    if (path === `/api/status-page/heartbeat/${slug}`) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(state.heartbeat));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as { port: number };
  state.url = `http://127.0.0.1:${String(port)}`;
  state.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  return state;
}
