// 人话多机监控桥真 HTTP 闭环测试（2026-12-10 T-0119，设计 3B §1.3）。
// 由 L1 工具闸自动发现执行：node --test "tools/gates/*.test.ts" "tools/*.test.ts"
// 在进程内拉起真实监听 127.0.0.1:0 的假 Uptime-Kuma 节点与假 R223 POST /api/event 服务，
// 完整验证：① 单次闪断零告警 + 连续 2 次失败告警 + 恢复带精确 durationSeconds；
// ② 同机 >=3 服务同掉或 Kuma 连续 2 次 502 自动合并为 1 条 kuma.host.down；
// ③ 设置坏代理 HTTP_PROXY/HTTPS_PROXY/NODE_USE_ENV_PROXY=1 时独立 Agent 直连 100% 成功且零明文令牌泄漏。
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  resolveIngestBearerToken,
  validateKumaBridgeConfig,
  type KumaBridgeIngestEvent,
} from "./kuma-bridge-core.ts";
import { createKumaBridgeRunner, runKumaBridgeCli } from "./kuma-bridge.ts";

interface FakeKumaNode {
  origin: string;
  setHttpStatus(code: number): void;
  setRedirect(location: string | null): void;
  setHeartbeats(statusesById: Record<string, number>): void;
  close(): Promise<void>;
}

interface RecordedIngestRequest {
  authHeader: string;
  path: string;
  event: KumaBridgeIngestEvent;
}

interface FakeR223Server {
  origin: string;
  received: RecordedIngestRequest[];
  close(): Promise<void>;
}

async function startFakeKumaServer(
  slug: string,
  monitors: ReadonlyArray<{ id: string; name: string }>,
): Promise<FakeKumaNode> {
  let responseCode = 200;
  let redirectLocation: string | null = null;
  let statuses: Record<string, number> = Object.fromEntries(monitors.map((m) => [m.id, 1]));

  const server = http.createServer((req, res) => {
    if (redirectLocation !== null) {
      res.writeHead(302, { location: redirectLocation });
      res.end();
      return;
    }
    if (responseCode !== 200) {
      res.writeHead(responseCode, { "content-type": "text/plain" });
      res.end("upstream error");
      return;
    }
    if (req.url === `/api/status-page/${slug}`) {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          publicGroupList: [
            {
              name: "托管业务组",
              monitorList: monitors.map((m) => ({ id: m.id, name: m.name })),
            },
          ],
        }),
      );
      return;
    }
    if (req.url === `/api/status-page/heartbeat/${slug}`) {
      const heartbeatList: Record<string, Array<{ status: number; time: string }>> = {};
      for (const m of monitors) {
        heartbeatList[m.id] = [{ status: statuses[m.id] ?? 1, time: "2026-12-10 10:00:00" }];
      }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ heartbeatList, uptimeList: {} }));
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const port = (server.address() as AddressInfo).port;
  return {
    origin: `http://127.0.0.1:${String(port)}`,
    setHttpStatus(code: number) {
      responseCode = code;
    },
    setRedirect(location: string | null) {
      redirectLocation = location;
    },
    setHeartbeats(next: Record<string, number>) {
      statuses = { ...next };
    },
    close() {
      return new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

async function startFakeR223Server(): Promise<FakeR223Server> {
  const received: RecordedIngestRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (req.method === "POST" && req.url === "/api/event") {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as KumaBridgeIngestEvent;
        received.push({
          authHeader: String(req.headers.authorization ?? ""),
          path: req.url,
          event: body,
        });
        res.writeHead(201, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ entryId: received.length, deduplicated: false }));
        return;
      }
      res.writeHead(404).end();
    });
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const port = (server.address() as AddressInfo).port;
  return {
    origin: `http://127.0.0.1:${String(port)}`,
    received,
    close() {
      return new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

const TEST_TOKEN = "nx_lit_test_random_256bit_token_value_for_bridge_01";

test("单服务 2 次失败防抖、持续掉线零重复刷屏与恢复携带精确 durationSeconds", async (t) => {
  const kuma = await startFakeKumaServer("prod", [
    { id: "101", name: "证书管理服务" },
    { id: "102", name: "文档归档服务" },
  ]);
  const r223 = await startFakeR223Server();
  t.after(async () => {
    await kuma.close();
    await r223.close();
  });

  const validated = validateKumaBridgeConfig({
    ingestUrl: `${r223.origin}/api/event`,
    ingestTokenEnv: "NEXUS_KUMA_BRIDGE_TOKEN",
    nodes: [
      {
        nodeId: "prod-alpha",
        nodeLabel: "生产一号节点",
        baseUrl: kuma.origin,
        slug: "prod",
        services: [{ monitorId: "101", projectSlug: "cert-hub", label: "证书管理服务" }],
      },
    ],
  });
  assert.ok(validated.ok);
  const runner = createKumaBridgeRunner({ config: validated.config, bearerToken: TEST_TOKEN });
  const tBase = Date.parse("2026-12-10T10:00:00.000Z");

  // 1. 单次瞬时抖动（第 1 拍 down，第 2 拍恢复 up）：全程 0 告警
  kuma.setHeartbeats({ "101": 0, "102": 1 });
  await runner.pollOnce(tBase);
  assert.equal(r223.received.length, 0);

  kuma.setHeartbeats({ "101": 1, "102": 1 });
  await runner.pollOnce(tBase + 30_000);
  assert.equal(r223.received.length, 0);

  // 2. 连续 2 拍 down（tBase + 60s 首败，tBase + 90s 确认）：精确发 1 条 kuma.service.down
  const downStartMs = tBase + 60_000;
  kuma.setHeartbeats({ "101": 0, "102": 1 });
  await runner.pollOnce(downStartMs);
  assert.equal(r223.received.length, 0);

  await runner.pollOnce(downStartMs + 30_000);
  assert.equal(r223.received.length, 1);
  const downReq = r223.received[0]!;
  assert.equal(downReq.authHeader, `Bearer ${TEST_TOKEN}`);
  assert.equal(downReq.event.kind, "kuma.service.down");
  assert.equal(downReq.event.severity, "critical");
  assert.equal(downReq.event.projectSlug, "cert-hub");
  assert.equal(downReq.event.correlationKey, "kuma:service:prod-alpha:cert-hub");
  assert.match(
    downReq.event.title,
    /生产节点 生产一号节点 上的服务「证书管理服务」连续两次探测无响应/u,
  );

  // 3. 第 3 拍持续 down（+ maintenance 服务不计故障）：不重复刷屏
  kuma.setHeartbeats({ "101": 0, "102": 3 });
  await runner.pollOnce(downStartMs + 60_000);
  assert.equal(r223.received.length, 1);

  // 4. 255 秒（4 分 15 秒）后恢复绿灯：发出同 correlationKey 的 kuma.service.recovered
  kuma.setHeartbeats({ "101": 1, "102": 1 });
  await runner.pollOnce(downStartMs + 255_000);
  assert.equal(r223.received.length, 2);
  const recEv = r223.received[1]!.event;
  assert.equal(recEv.kind, "kuma.service.recovered");
  assert.equal(recEv.severity, "info");
  assert.equal(recEv.correlationKey, downReq.event.correlationKey);
  assert.equal(recEv.attributes.durationSeconds, 255);
  assert.match(recEv.title, /已恢复正常（持续 4 分 15 秒）/u);
});

test("整机防刷屏合并：同机 >=3 服务同掉，以及 Kuma 端点连续 2 次 502/302 不可达均仅发 1 条 kuma.host.down", async (t) => {
  const nodeA = await startFakeKumaServer("alpha", [
    { id: "1", name: "服务甲" },
    { id: "2", name: "服务乙" },
    { id: "3", name: "服务丙" },
  ]);
  const nodeB = await startFakeKumaServer("beta", [{ id: "9", name: "服务丁" }]);
  const r223 = await startFakeR223Server();
  t.after(async () => {
    await nodeA.close();
    await nodeB.close();
    await r223.close();
  });

  const validated = validateKumaBridgeConfig({
    ingestUrl: `${r223.origin}/api/event`,
    ingestTokenEnv: "NEXUS_KUMA_BRIDGE_TOKEN",
    nodes: [
      { nodeId: "node-a", nodeLabel: "生产甲机", baseUrl: nodeA.origin, slug: "alpha" },
      { nodeId: "node-b", nodeLabel: "生产乙机", baseUrl: nodeB.origin, slug: "beta" },
    ],
  });
  assert.ok(validated.ok);
  const runner = createKumaBridgeRunner({ config: validated.config, bearerToken: TEST_TOKEN });
  const t0 = Date.parse("2026-12-10T12:00:00.000Z");

  // node-a 3 个服务同时掉线，node-b 的 Kuma 返回 502（及第 2 轮返回 302 重定向亦不跟随并判不可达）
  nodeA.setHeartbeats({ "1": 0, "2": 0, "3": 0 });
  nodeB.setHttpStatus(502);
  await runner.pollOnce(t0);
  assert.equal(r223.received.length, 0); // 第 1 轮均处于防抖期

  nodeB.setRedirect("http://127.0.0.1:9/evil-redirect");
  await runner.pollOnce(t0 + 30_000);
  // 两个节点各精确合并为 1 条 kuma.host.down，0 条单服务刷屏
  assert.equal(r223.received.length, 2);
  const kinds = r223.received.map((r) => `${r.event.hostNode}:${r.event.kind}`).sort();
  assert.deepEqual(kinds, ["node-a:kuma.host.down", "node-b:kuma.host.down"]);
  for (const req of r223.received) {
    assert.match(req.event.title, /^生产服务器「生产[甲乙]机」连接中断$/u);
  }

  // 全部恢复：两个节点各发 1 条 kuma.host.recovered，携带 durationSeconds = 90
  nodeA.setHeartbeats({ "1": 1, "2": 1, "3": 1 });
  nodeB.setRedirect(null);
  nodeB.setHttpStatus(200);
  await runner.pollOnce(t0 + 90_000);
  assert.equal(r223.received.length, 4);
  const recEvents = r223.received.slice(2).map((r) => r.event);
  assert.deepEqual(recEvents.map((e) => `${e.hostNode}:${e.kind}`).sort(), [
    "node-a:kuma.host.recovered",
    "node-b:kuma.host.recovered",
  ]);
  for (const ev of recEvents) {
    assert.equal(ev.attributes.durationSeconds, 90);
    assert.equal(ev.correlationKey, `kuma:host:${ev.hostNode}`);
  }
});

test("坏代理环境变量下直连 127.0.0.1 仍 100% 成功，且配置与日志严格零明文令牌泄漏", async (t) => {
  // 校验拒绝明文令牌入配置，且令牌错误消息不回显原值
  const badCfg = validateKumaBridgeConfig({
    ingestUrl: "http://127.0.0.1:4260/api/event",
    ingestTokenEnv: "nx_lit_leaked_secret_in_config",
    ingestToken: "nx_lit_leaked_secret_in_config",
    nodes: [{ nodeId: "n1", baseUrl: "http://127.0.0.1:8290", slug: "default" }],
  });
  assert.equal(badCfg.ok, false);

  const badTok = resolveIngestBearerToken("MY_BRIDGE_TOK", { MY_BRIDGE_TOK: "wrong_secret_val" });
  assert.equal(badTok.ok, false);
  if (!badTok.ok) assert.equal(badTok.reason.includes("wrong_secret_val"), false);

  const kuma = await startFakeKumaServer("local", [
    { id: "1", name: "服务一" },
    { id: "2", name: "服务二" },
    { id: "3", name: "服务三" },
  ]);
  const r223 = await startFakeR223Server();
  const dir = await mkdtemp(join(tmpdir(), "nexus-kuma-bridge-"));

  const prevHttpProxy = process.env.HTTP_PROXY;
  const prevHttpsProxy = process.env.HTTPS_PROXY;
  const prevUseEnvProxy = process.env.NODE_USE_ENV_PROXY;
  process.env.HTTP_PROXY = "http://127.0.0.1:1";
  process.env.HTTPS_PROXY = "http://127.0.0.1:1";
  process.env.NODE_USE_ENV_PROXY = "1";

  t.after(async () => {
    if (prevHttpProxy === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = prevHttpProxy;
    if (prevHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = prevHttpsProxy;
    if (prevUseEnvProxy === undefined) delete process.env.NODE_USE_ENV_PROXY;
    else process.env.NODE_USE_ENV_PROXY = prevUseEnvProxy;
    await kuma.close();
    await r223.close();
    await rm(dir, { recursive: true, force: true });
  });

  // 通过 CLI --config --once 验证文件加载 + failureThreshold=1 单拍触发直连成功
  kuma.setHeartbeats({ "1": 0, "2": 0, "3": 0 });
  const cfgPath = join(dir, "kuma-bridge.json");
  await writeFile(
    cfgPath,
    JSON.stringify({
      ingestUrl: `${r223.origin}/api/event`,
      ingestTokenEnv: "TEST_KUMA_BRIDGE_SECRET",
      failureThreshold: 1,
      nodes: [{ nodeId: "prod-1", nodeLabel: "生产主机", baseUrl: kuma.origin, slug: "local" }],
    }),
    "utf8",
  );

  const logs: string[] = [];
  const exitCode = await runKumaBridgeCli(
    ["--config", cfgPath, "--once"],
    { TEST_KUMA_BRIDGE_SECRET: TEST_TOKEN },
    { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
  );
  assert.equal(exitCode, 0);
  assert.equal(r223.received.length, 1);
  assert.equal(r223.received[0]?.event.kind, "kuma.host.down");
  for (const line of logs) {
    assert.equal(line.includes(TEST_TOKEN), false, "日志严禁回显 Bearer 令牌明文");
  }
});
