import type { DatabaseHandle } from "@nexus/db";
import { FAKE_PREVIEW_APP_SCRIPT, type PreviewInstanceView } from "@nexus/preview-relay";
import { projectRepoPath } from "@nexus/projects";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { connect as netConnect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listenWithFallback, type Listening } from "./listen.ts";
import { boot, call, createTestDatabase, type TestApp } from "./testing/kit.ts";
import { create as createProject, createdId, git, signIn } from "./testing/projects.ts";

/**
 * `/preview/{slug}/*` 零依赖 WebSocket 双向隧道防 CSWSH 集成测试（PR-13、PR-14，2026-12-07）。
 */

const HEAVY = 90_000;
const q = (value: string): string => JSON.stringify(value);
const fakeStartCmd = (): string =>
  `${q(process.execPath)} ${q(FAKE_PREVIEW_APP_SCRIPT)} --version=ws`;

async function pollUntil(label: string, check: () => Promise<boolean>): Promise<void> {
  const deadline = performance.now() + 15_000;
  while (!(await check())) {
    if (performance.now() > deadline) throw new Error(`等不到：${label}`);
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

async function pushPreviewDecl(repoPath: string): Promise<void> {
  const work = await mkdtemp(join(tmpdir(), "nexus-preview-ws-git-"));
  const gitEnv = {
    GIT_AUTHOR_NAME: "tester",
    GIT_AUTHOR_EMAIL: "tester@example.test",
    GIT_COMMITTER_NAME: "tester",
    GIT_COMMITTER_EMAIL: "tester@example.test",
  };
  try {
    await git(["clone", repoPath, work], undefined, gitEnv);
    await writeFile(
      join(work, "nexus.preview.json"),
      JSON.stringify({ start: fakeStartCmd(), healthPath: "/api/health" }),
      "utf8",
    );
    await git(["add", "-A"], work, gitEnv);
    await git(["commit", "-m", "add preview decl"], work, gitEnv);
    await git(["push", "origin", "HEAD:main"], work, gitEnv);
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}

function encodeClientWsFrame(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const len = payload.length;
  const header = len < 126 ? Buffer.alloc(6) : Buffer.alloc(8);
  header[0] = 0x80 | (opcode & 0x0f);
  if (len < 126) {
    header[1] = 0x80 | len;
    mask.copy(header, 2);
  } else {
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    mask.copy(header, 4);
  }
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i += 1) masked[i] = payload[i]! ^ mask[i % 4]!;
  return Buffer.concat([header, masked]);
}

function decodeServerWsFrame(
  buf: Buffer,
): { opcode: number; payload: Buffer; consumed: number } | undefined {
  if (buf.length < 2) return undefined;
  const opcode = buf[0]! & 0x0f;
  let len = buf[1]! & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buf.length < 4) return undefined;
    len = buf.readUInt16BE(2);
    offset = 4;
  }
  if (buf.length < offset + len) return undefined;
  return { opcode, payload: buf.subarray(offset, offset + len), consumed: offset + len };
}

function rawWsHandshake(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{ statusLine: string; rawHead: string; socket: Socket; trailing: Buffer }> {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: "127.0.0.1", port });
    socket.once("error", reject);
    socket.once("connect", () => {
      const lines = [
        `GET ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${String(port)}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version: 13",
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
      ];
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
    });
    let acc = Buffer.alloc(0);
    const onData = (chunk: Buffer): void => {
      acc = Buffer.concat([acc, chunk]);
      const end = acc.indexOf("\r\n\r\n");
      if (end < 0) return;
      socket.off("data", onData);
      const rawHead = acc.subarray(0, end).toString("utf8");
      resolve({
        statusLine: rawHead.split("\r\n")[0] ?? "",
        rawHead,
        socket,
        trailing: acc.subarray(end + 4),
      });
    };
    socket.on("data", onData);
  });
}

let database: DatabaseHandle;
let root: string;
let app: TestApp;
let listening: Listening;
let projectId: string;
let aliceCookie: string;
let bobCookie: string;

beforeAll(async () => {
  database = await createTestDatabase();
  root = await mkdtemp(join(tmpdir(), "nexus-preview-ws-"));
  app = await boot({
    db: database.db,
    projectsRoot: join(root, "projects"),
    dataDir: root,
    previewRoot: join(root, "previews"),
    previewRelay: {
      tuning: { portMin: 29320, portMax: 29330, healthPollIntervalMs: 50, readyTimeoutMs: 10_000 },
    },
  });
  listening = await listenWithFallback(app.app, "127.0.0.1", 29450, 30);
  listening.server.on("upgrade", app.previewRelay.wsUpgradeHandler);
  aliceCookie = (await signIn(database.db, app.app, "alice")).cookie;
  bobCookie = (await signIn(database.db, app.app, "bob")).cookie;
  projectId = createdId(await createProject(app.app, aliceCookie, { slug: "ws-demo" }));
  await pushPreviewDecl(projectRepoPath(join(root, "projects"), projectId));
}, HEAVY);

afterAll(async () => {
  await app.previewRelay.service.shutdown();
  listening?.server.closeAllConnections?.();
  await new Promise<void>((resolve) => listening?.server.close(() => resolve()));
  await database.close();
  await rm(root, { recursive: true, force: true }).catch(() => undefined);
});

describe("WebSocket 升级防 CSWSH、双向隧道与停机断开（PR-13、PR-14）", () => {
  it(
    "缺失/异源 Origin 回 403、未登录 401、跨工程 404；同源建连文本/二进制互通且 stop 立即断开",
    async () => {
      expect(
        (
          await call(app.app, `/api/v1/projects/${projectId}/preview/start`, {
            method: "POST",
            cookie: aliceCookie,
            body: {},
          })
        ).status,
      ).toBe(202);
      await pollUntil("ws-demo 就绪", async () => {
        const r = await call(app.app, `/api/v1/projects/${projectId}/preview`, {
          cookie: aliceCookie,
        });
        return (r.body as { preview: PreviewInstanceView }).preview.status === "running";
      });

      const serverOrigin = `http://127.0.0.1:${String(listening.port)}`;
      for (const [headers, expected] of [
        [{ Cookie: aliceCookie }, "403"],
        [{ Origin: "https://evil.example", Cookie: aliceCookie }, "403"],
        [{ Origin: serverOrigin }, "401"],
        [{ Origin: serverOrigin, Cookie: bobCookie }, "404"],
      ] as const) {
        const res = await rawWsHandshake(listening.port, "/preview/ws-demo/ws", headers);
        expect(res.statusLine).toContain(expected);
        res.socket.destroy();
      }

      // 1. 非 101 重定向响应必须消毒 Location（防回环端口泄露）与 Set-Cookie（防会话固定）。
      const redir = await rawWsHandshake(listening.port, "/preview/ws-demo/ws-redirect", {
        Origin: serverOrigin,
        Cookie: aliceCookie,
      });
      expect(redir.statusLine).toContain("302");
      expect(redir.rawHead).toContain("Location: /preview/ws-demo/login");
      expect(redir.rawHead).not.toContain("127.0.0.1");
      expect(redir.rawHead).not.toContain("nexus_session");
      expect(redir.rawHead).toContain("Set-Cookie: redir_pref=1; Path=/preview/ws-demo/");
      redir.socket.destroy();

      // 2. 101 升级响应必须剔除 nexus_session、限缩业务 Cookie Path 并保持帧透传。
      const ok = await rawWsHandshake(listening.port, "/preview/ws-demo/ws?room=1&injectCookie=1", {
        Origin: serverOrigin,
        Cookie: `${aliceCookie}; ws_app=ok`,
        "X-Nexus-User": "spoof-ws",
      });
      expect(ok.statusLine).toContain("101");
      expect(ok.rawHead).not.toContain("nexus_session");
      expect(ok.rawHead).not.toContain("evil.test");
      expect(ok.rawHead).toContain("Set-Cookie: ws_pref=dark; Path=/preview/ws-demo/");
      expect(ok.rawHead).toContain("Set-Cookie: ws_scoped=1; Path=/preview/ws-demo/sub");

      let recvBuf = ok.trailing;
      const readFrame = (): Promise<{ opcode: number; payload: Buffer }> =>
        new Promise((resolve, reject) => {
          const check = (): boolean => {
            const decoded = decodeServerWsFrame(recvBuf);
            if (decoded === undefined) return false;
            recvBuf = recvBuf.subarray(decoded.consumed);
            resolve({ opcode: decoded.opcode, payload: decoded.payload });
            return true;
          };
          if (check()) return;
          const onData = (chunk: Buffer): void => {
            recvBuf = Buffer.concat([recvBuf, chunk]);
            if (check()) ok.socket.off("data", onData);
          };
          ok.socket.on("data", onData);
          ok.socket.once("error", reject);
        });

      ok.socket.write(encodeClientWsFrame(0x01, Buffer.from("hello-ws", "utf8")));
      expect((await readFrame()).payload.toString("utf8")).toBe("echo:hello-ws");

      const binPayload = Buffer.from([0, 1, 2, 255, 128, 42]);
      ok.socket.write(encodeClientWsFrame(0x02, binPayload));
      const binReply = await readFrame();
      expect(binReply.opcode).toBe(0x02);
      expect(Buffer.compare(binReply.payload, binPayload)).toBe(0);

      ok.socket.write(encodeClientWsFrame(0x01, Buffer.from("__headers__", "utf8")));
      const wsHeaders = JSON.parse((await readFrame()).payload.toString("utf8")) as {
        cookie: string | null;
        user: string | null;
        role: string | null;
        prefix: string | null;
        url: string;
      };
      expect(wsHeaders).toMatchObject({
        cookie: "ws_app=ok",
        user: "alice",
        role: "user",
        prefix: "/preview/ws-demo",
        url: "/ws?room=1&injectCookie=1",
      });

      const closed = new Promise<void>((resolve) => ok.socket.once("close", () => resolve()));
      expect(
        (
          await call(app.app, `/api/v1/projects/${projectId}/preview/stop`, {
            method: "POST",
            cookie: aliceCookie,
          })
        ).status,
      ).toBe(200);
      await closed;
    },
    HEAVY,
  );
});
