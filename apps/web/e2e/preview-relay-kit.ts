// Helpers for `preview-relay.spec.ts` (extracted 2026-12-10 T-0114 to keep modified spec <= 300 lines).
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { type GitWork, runGit } from "./git-access-kit.ts";

export const previewPanel = (page: Page): Locator => page.getByRole("region", { name: "开发预览" });
export const logDialog = (page: Page): Locator =>
  page.getByRole("dialog", { name: "预览运行日志" });

export function previewDeclarationJson(): string {
  return JSON.stringify(
    {
      start: "node server.mjs",
      healthPath: "/api/health",
      readyTimeoutSeconds: 30,
    },
    null,
    2,
  );
}

/** 极简回环 HTTP + RFC 6455 WebSocket 回显脚本：仅用 Node 内建模块，零外部依赖。 */
export function previewServerScript(version: string): string {
  return `import { createHash } from "node:crypto";
import { createServer } from "node:http";

const VERSION = ${JSON.stringify(version)};
const PORT = Number(process.env.PORT ?? process.env.NEXUS_PREVIEW_PORT ?? "0");
const HOST = process.env.HOST ?? "127.0.0.1";
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeTextFrame(text) {
  const payload = Buffer.from(text, "utf8");
  const header = Buffer.alloc(2);
  header[0] = 0x81;
  header[1] = payload.length;
  return Buffer.concat([header, payload]);
}

const server = createServer((req, res) => {
  const url = req.url ?? "/";
  if (url === "/api/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, version: VERSION }));
    return;
  }
  const user = String(req.headers["x-nexus-user"] ?? "");
  const role = String(req.headers["x-nexus-role"] ?? "");
  const preview = String(req.headers["x-nexus-preview"] ?? "");
  const prefix = String(req.headers["x-forwarded-prefix"] ?? "");
  const hasSession = String(req.headers.cookie ?? "").includes("nexus_session");
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(
    \`<!doctype html><html><body><h1 id="ver">preview-e2e-\${VERSION}</h1><p id="meta">user:\${user}|role:\${role}|preview:\${preview}|prefix:\${prefix}|cookie:\${hasSession ? "leaked" : "none"}</p></body></html>\`,
  );
});

server.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  if (typeof key !== "string" || key === "") {
    socket.destroy();
    return;
  }
  const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      \`Sec-WebSocket-Accept: \${accept}\`,
      "",
      "",
    ].join("\\r\\n"),
  );
  let buf = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      const len = buf[1] & 0x7f;
      if (len >= 126) return;
      const need = 2 + (masked ? 4 : 0) + len;
      if (buf.length < need) return;
      const mask = masked ? buf.subarray(2, 6) : null;
      const payload = Buffer.from(buf.subarray(masked ? 6 : 2, need));
      buf = buf.subarray(need);
      if (mask) {
        for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
      }
      if (opcode === 0x08) {
        socket.end();
        return;
      }
      if (opcode === 0x01) {
        socket.write(encodeTextFrame("echo:" + payload.toString("utf8")));
      }
    }
  });
  socket.on("error", () => socket.destroy());
});

const shutdown = () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 200).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

server.listen(PORT, HOST, () => {
  console.log(\`preview-e2e-ready version=\${VERSION}\`);
});
`;
}

export async function commitFiles(
  work: GitWork,
  files: Record<string, string>,
  message: string,
): Promise<string> {
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(work.dir, name), content, "utf8");
  }
  const opts = { secret: undefined, emptyConfig: work.emptyConfig };
  const added = await runGit(work.dir, opts, ["add", "-A"]);
  if (added.code !== 0) throw new Error(`git add 失败：${added.output}`);
  const committed = await runGit(work.dir, opts, ["commit", "-q", "-m", message]);
  if (committed.code !== 0) throw new Error(`git commit 失败：${committed.output}`);
  const head = await runGit(work.dir, opts, ["rev-parse", "HEAD"]);
  if (head.code !== 0) throw new Error(`git rev-parse 失败：${head.output}`);
  return head.output.trim();
}
