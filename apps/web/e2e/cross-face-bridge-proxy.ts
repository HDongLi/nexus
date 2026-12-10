// Lightweight loopback edge reverse proxy for dual-instance cross-face Playwright E2E (2026-12-10 T-0118).
// Routes /api*, /git*, /preview*, /signin-oidc* to the target API process and frontend assets to shared Vite.
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { createServer as createNetServer } from "node:net";

function canListenHost(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createNetServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, host, () => probe.close(() => resolve(true)));
  });
}

export async function nextLoopbackPort(start: number): Promise<number> {
  for (let port = start; port < start + 80; port++) {
    if ((await canListenHost(port, "127.0.0.1")) && (await canListenHost(port, "localhost"))) {
      return port;
    }
  }
  throw new Error(`从 ${String(start)} 起找不到空闲回环端口`);
}

function isBackendPath(urlPath: string): boolean {
  return (
    urlPath.startsWith("/api/") ||
    urlPath === "/api" ||
    urlPath.startsWith("/git/") ||
    urlPath.startsWith("/preview/") ||
    urlPath.startsWith("/signin-oidc")
  );
}

export async function startEdgeProxy(
  port: number,
  apiOrigin: string,
  webAssetOrigin: string,
  bindIpv6Loopback: boolean,
): Promise<() => Promise<void>> {
  const apiUrl = new URL(apiOrigin);
  const webUrl = new URL(webAssetOrigin);
  const handler = (req: IncomingMessage, res: ServerResponse) => {
    const path = req.url ?? "/";
    const toApi = isBackendPath(path);
    const target = toApi ? apiUrl : webUrl;
    const headers = { ...req.headers };
    if (!toApi) headers.host = target.host;
    const upstream = httpRequest(
      {
        hostname: target.hostname,
        port: Number(target.port),
        path,
        method: req.method,
        headers,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(res);
      },
    );
    upstream.on("error", (err) => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
      res.end(err.message);
    });
    req.pipe(upstream);
  };

  const servers: Server[] = [];
  const listenOne = (host: string, required: boolean) =>
    new Promise<void>((resolve, reject) => {
      const srv = createServer(handler);
      srv.on("upgrade", (_req, socket) => socket.destroy());
      srv.once("error", (err) => (required ? reject(err) : resolve()));
      srv.listen(port, host, () => {
        servers.push(srv);
        resolve();
      });
    });

  await listenOne("127.0.0.1", true);
  if (bindIpv6Loopback) await listenOne("::1", false);

  return async () => {
    await Promise.all(
      servers.map(
        (srv) =>
          new Promise<void>((resolve) => {
            srv.closeAllConnections?.();
            srv.close(() => resolve());
          }),
      ),
    );
  };
}
