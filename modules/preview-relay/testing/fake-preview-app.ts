import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

/**
 * 集成与端到端测试用回环 HTTP + RFC 6455 WebSocket 极轻桩脚本（设计 D2，2026-12-07）。
 * 仅依赖 Node 内置模块，可直接由 `node fake-preview-app.ts` 运行；零 *Sync 调用（遵守 blocking 闸）。
 *
 * 参数：
 *   --delay-ms=<N>                就绪前延时毫秒
 *   --crash-ms=<N>                启动后 N 毫秒以退出码 1 自毁
 *   --unhealthy                   /api/health 始终返回 503
 *   --version=<text>              响应体中回显的版本标识
 *   --log-line=<text>             启动时向标准输出打印一行日志
 *   --spawn-child-pid-file=<path> 额外拉起一个长驻孙进程并把其 PID 写入指定文件（验连树收）
 */

function argValue(prefix: string): string | undefined {
  const found = process.argv.slice(2).find((item) => item.startsWith(prefix));
  return found === undefined ? undefined : found.slice(prefix.length);
}

const delayMs = Number(argValue("--delay-ms=") ?? "0");
const crashMs = Number(argValue("--crash-ms=") ?? "-1");
const termDelayMs = Number(argValue("--term-delay-ms=") ?? "0");
const ignoreSigterm = process.argv.slice(2).includes("--ignore-sigterm");
const unhealthy = process.argv.slice(2).includes("--unhealthy");
const version = argValue("--version=") ?? "v1";
const logLine = argValue("--log-line=");
const childPidFile = argValue("--spawn-child-pid-file=");
const port = Number(process.env.PORT ?? process.env.NEXUS_PREVIEW_PORT ?? "0");
const host = process.env.HOST ?? "127.0.0.1";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function attachWsEcho(req: IncomingMessage, socket: Duplex): void {
  const url = req.url ?? "/";
  if (url.startsWith("/ws-redirect")) {
    socket.write(
      [
        "HTTP/1.1 302 Found",
        `Location: http://127.0.0.1:${String(port)}/login`,
        "Set-Cookie: nexus_session=redir-hijack; Path=/; HttpOnly",
        "Set-Cookie: redir_pref=1; Path=/; Domain=evil.test",
        "Connection: close",
        "",
        "",
      ].join("\r\n"),
    );
    socket.end();
    return;
  }
  const key = req.headers["sec-websocket-key"];
  if (typeof key !== "string" || key === "") {
    socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  const accept = createHash("sha1").update(`${key}${WS_GUID}`).digest("base64");
  const respHeaders = [
    "HTTP/1.1 101 Switching Protocols",
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Accept: ${accept}`,
  ];
  if (url.includes("injectCookie=1")) {
    respHeaders.push(
      "Set-Cookie: nexus_session=ws-hijack; Path=/; HttpOnly",
      "Set-Cookie: ws_pref=dark; Path=/; Domain=evil.test",
      "Set-Cookie: ws_scoped=1; Path=/preview/ws-demo/sub",
    );
  }
  socket.write(`${respHeaders.join("\r\n")}\r\n\r\n`);

  let buf = Buffer.alloc(0);
  const headerInfo = JSON.stringify({
    cookie: req.headers.cookie ?? null,
    user: req.headers["x-nexus-user"] ?? null,
    role: req.headers["x-nexus-role"] ?? null,
    preview: req.headers["x-nexus-preview"] ?? null,
    prefix: req.headers["x-forwarded-prefix"] ?? null,
    url: req.url ?? "",
  });

  socket.on("data", (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const opcode = buf[0]! & 0x0f;
      const masked = (buf[1]! & 0x80) !== 0;
      let payloadLen = buf[1]! & 0x7f;
      let offset = 2;
      if (payloadLen === 126) {
        if (buf.length < 4) return;
        payloadLen = buf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buf.length < 10) return;
        payloadLen = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + payloadLen) return;
      const mask = masked ? buf.subarray(offset, offset + 4) : undefined;
      offset += maskLen;
      const payload = Buffer.from(buf.subarray(offset, offset + payloadLen));
      buf = buf.subarray(offset + payloadLen);
      if (mask !== undefined) {
        for (let i = 0; i < payload.length; i += 1) {
          payload[i] = payload[i]! ^ mask[i % 4]!;
        }
      }
      if (opcode === 0x08) {
        socket.write(encodeWsFrame(0x08, Buffer.alloc(0)));
        socket.end();
        return;
      }
      if (opcode === 0x09) {
        socket.write(encodeWsFrame(0x0a, payload));
        continue;
      }
      if (opcode === 0x01) {
        const text = payload.toString("utf8");
        const reply = text === "__headers__" ? headerInfo : `echo:${text}`;
        socket.write(encodeWsFrame(0x01, Buffer.from(reply, "utf8")));
      } else if (opcode === 0x02) {
        socket.write(encodeWsFrame(0x02, payload));
      }
    }
  });
  socket.on("error", () => socket.destroy());
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main(): Promise<void> {
  if (logLine !== undefined) console.log(logLine);
  console.log(`fake-preview-boot version=${version}`);

  let grandchild: ChildProcess | undefined;
  if (childPidFile !== undefined) {
    grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    if (grandchild.pid !== undefined) {
      await writeFile(childPidFile, String(grandchild.pid), "utf8");
    }
  }

  if (crashMs >= 0) {
    const timer = setTimeout(() => {
      console.error("fake-preview-crash");
      process.exit(1);
    }, crashMs);
    timer.unref();
  }

  if (delayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }

  const server = createServer((req, res) => {
    void (async () => {
      const url = req.url ?? "/";
      if (url === "/api/health") {
        res.statusCode = unhealthy ? 503 : 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: !unhealthy, version }));
        return;
      }
      if (url.startsWith("/set-cookie")) {
        res.statusCode = 200;
        res.setHeader("set-cookie", [
          "nexus_session=evil-stolen; Path=/; HttpOnly",
          "app_pref=dark; Path=/",
          "scoped_pref=1; Path=/preview/demo/sub",
        ]);
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (url.startsWith("/redirect-rel")) {
        res.statusCode = 302;
        res.setHeader("location", "/next?from=rel");
        res.end();
        return;
      }
      if (url.startsWith("/redirect-abs")) {
        res.statusCode = 302;
        res.setHeader("location", `http://127.0.0.1:${String(port)}/dashboard?x=1`);
        res.end();
        return;
      }
      if (url.startsWith("/sse")) {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        res.write("data: event-1\n\n");
        setTimeout(() => {
          res.write("data: event-2\n\n");
          res.end();
        }, 20);
        return;
      }
      if (url.startsWith("/hang-header")) {
        // 故意永不回响应头，用于测试代理 504 超时。
        return;
      }
      if (url.startsWith("/drop-early")) {
        // 立刻硬断连接，用于验证慢请求体遇到上游 502 不死锁。
        req.socket.destroy();
        return;
      }
      if (url.startsWith("/early-reply")) {
        // 不读请求体直接回 400，用于验证慢请求体遇到上游早回响应不死锁。
        res.writeHead(400, { "content-type": "application/json", connection: "close" });
        res.end(JSON.stringify({ early: true }));
        return;
      }
      if (url.startsWith("/echo")) {
        const body = await readBody(req);
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            method: req.method,
            url,
            headers: req.headers,
            body,
            version,
            env: process.env,
          }),
        );
        return;
      }
      res.statusCode = 200;
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(`<html><body>preview-ok:${version}:${url}</body></html>`);
    })();
  });

  server.on("upgrade", (req, socket) => {
    attachWsEcho(req, socket);
  });

  const finishStop = (): void => {
    grandchild?.kill("SIGKILL");
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 200).unref();
  };
  const stop = (): void => {
    if (ignoreSigterm) {
      console.log("fake-preview-ignored-sigterm");
      return;
    }
    if (termDelayMs > 0) {
      setTimeout(finishStop, termDelayMs).unref();
      return;
    }
    finishStop();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);

  server.listen(port, host, () => {
    console.log(`fake-preview-ready version=${version}`);
  });
}

void main();
