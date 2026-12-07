import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import http from "node:http";
import { verifyCosAuthorization } from "../cos-signer.ts";
import {
  ObjectStoreError,
  targetFingerprintOf,
  type ObjectStoreAdapter,
  type ObjectStoreErrorKind,
  type ObjectStoreTarget,
  type RemoteHeadResult,
  type UploadFileInput,
} from "../object-store.ts";

/**
 * 异地容灾测试假件（设计 P6 §1.4、§2.5）：
 * 1. createFakeObjectStore：纯内存实现，替换真实适配器即可跑通业务与集成用例（验证 DR-08）；
 * 2. startFakeCosServer：本地真实 node:http 假 COS 服务端，严格校验 COS Auth v5 签名头，
 *    支持 HEAD、单 PUT、Multipart Upload（Initiate/UploadPart/Complete/Abort）与 DELETE。
 */

export interface FakeStoredObject {
  body: Buffer;
  sha256: string;
  contentType: string;
  storageClass: string;
  etag: string;
}

export interface FakeObjectStore {
  adapter: ObjectStoreAdapter;
  objects: Map<string, FakeStoredObject>;
  deletedKeys: string[];
  headCount: number;
  uploadCount: number;
  failNextUpload?: ObjectStoreErrorKind | undefined;
  holdNextUpload?: (() => Promise<void>) | undefined;
}

export function createFakeObjectStore(options?: {
  provider?: string;
  bucket?: string;
  region?: string;
  prefix?: string;
}): FakeObjectStore {
  const provider = options?.provider ?? "cos";
  const bucket = options?.bucket ?? "dr-fake-bucket";
  const region = options?.region ?? "ap-test";
  const prefix = options?.prefix ?? "nexus-dr";
  const target: ObjectStoreTarget = {
    provider,
    bucket,
    region,
    prefix,
    fingerprint: targetFingerprintOf({ provider, bucket, region, prefix }),
  };
  const objects = new Map<string, FakeStoredObject>();
  const deletedKeys: string[] = [];

  const store: FakeObjectStore = {
    objects,
    deletedKeys,
    headCount: 0,
    uploadCount: 0,
    adapter: {
      target,
      async headObject(objectKey, signal): Promise<RemoteHeadResult> {
        if (signal?.aborted === true) throw new ObjectStoreError("aborted", "已中止");
        store.headCount += 1;
        const found = objects.get(objectKey);
        if (found === undefined) return { exists: false, sizeBytes: 0, sha256: "" };
        return { exists: true, sizeBytes: found.body.length, sha256: found.sha256 };
      },
      async uploadFile(input: UploadFileInput) {
        if (input.signal?.aborted === true) throw new ObjectStoreError("aborted", "已中止");
        store.uploadCount += 1;
        if (store.holdNextUpload !== undefined) {
          const hold = store.holdNextUpload;
          store.holdNextUpload = undefined;
          await hold();
          const abortedAfterHold = Boolean(input.signal?.aborted);
          if (abortedAfterHold) throw new ObjectStoreError("aborted", "已中止");
        }
        if (store.failNextUpload !== undefined) {
          const kind = store.failNextUpload;
          store.failNextUpload = undefined;
          throw new ObjectStoreError(kind, "注入对象存储失败");
        }
        const body = await readFile(input.localPath);
        const etag = `"${createHash("md5").update(body).digest("hex")}"`;
        objects.set(input.objectKey, {
          body,
          sha256: input.sha256,
          contentType: input.contentType,
          storageClass: "STANDARD",
          etag,
        });
        input.onProgress?.(body.length);
        return { etag };
      },
      async putJson(objectKey, body, signal) {
        if (signal?.aborted === true) throw new ObjectStoreError("aborted", "已中止");
        const buf = Buffer.from(body, "utf8");
        const sha256 = createHash("sha256").update(buf).digest("hex");
        objects.set(objectKey, {
          body: buf,
          sha256,
          contentType: "application/json; charset=utf-8",
          storageClass: "STANDARD",
          etag: `"${createHash("md5").update(buf).digest("hex")}"`,
        });
      },
      async deleteObject(objectKey, signal) {
        if (signal?.aborted === true) throw new ObjectStoreError("aborted", "已中止");
        deletedKeys.push(objectKey);
        objects.delete(objectKey);
      },
    },
  };
  return store;
}

export interface FakeCosRequest {
  method: string;
  pathname: string;
  query: Record<string, string>;
  objectKey: string;
}

export interface FakeCosServerOptions {
  secretId: string;
  secretKey: string;
  securityToken?: string | undefined;
  /** 可选钩子：按需自定义响应（用于注入分片故障、挂起或含内网信息的错误体）。 */
  onRequest?: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    meta: FakeCosRequest,
  ) => Promise<boolean> | boolean;
}

export interface FakeCosServer {
  url: string;
  objects: Map<string, FakeStoredObject>;
  requests: FakeCosRequest[];
  abortedUploads: string[];
  activeUploads: Map<string, { key: string; sha256: string; parts: Map<number, Buffer> }>;
  close(): Promise<void>;
}

async function readBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
  }
  return Buffer.concat(chunks);
}

export async function startFakeCosServer(options: FakeCosServerOptions): Promise<FakeCosServer> {
  const objects = new Map<string, FakeStoredObject>();
  const requests: FakeCosRequest[] = [];
  const abortedUploads: string[] = [];
  const activeUploads = new Map<
    string,
    {
      key: string;
      sha256: string;
      contentType: string;
      storageClass: string;
      parts: Map<number, Buffer>;
    }
  >();

  const server = http.createServer(async (req, res) => {
    try {
      const parsed = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
      const pathname = parsed.pathname;
      const objectKey = pathname.replace(/^\/+/, "");
      const query: Record<string, string> = {};
      for (const [k, v] of parsed.searchParams.entries()) query[k] = v;
      const method = (req.method ?? "GET").toUpperCase();
      const meta: FakeCosRequest = { method, pathname, query, objectKey };
      requests.push(meta);

      const authHeader = req.headers.authorization;
      const valid = verifyCosAuthorization({
        authorization: authHeader,
        method,
        pathname,
        query,
        headers: req.headers,
        secretId: options.secretId,
        secretKey: options.secretKey,
      });
      if (!valid) {
        res.writeHead(403, { "content-type": "application/xml" });
        res.end("<Error><Code>SignatureDoesNotMatch</Code></Error>");
        return;
      }
      if (
        options.securityToken !== undefined &&
        req.headers["x-cos-security-token"] !== options.securityToken
      ) {
        res.writeHead(403, { "content-type": "application/xml" });
        res.end("<Error><Code>InvalidToken</Code></Error>");
        return;
      }

      if (options.onRequest !== undefined) {
        const handled = await options.onRequest(req, res, meta);
        if (handled) return;
      }

      if (method === "HEAD") {
        const hit = objects.get(objectKey);
        if (hit === undefined) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          "content-length": String(hit.body.length),
          "content-type": hit.contentType,
          etag: hit.etag,
          "x-cos-meta-sha256": hit.sha256,
        });
        res.end();
        return;
      }

      if (method === "POST" && "uploads" in query) {
        await readBody(req);
        const uploadId = randomUUID();
        activeUploads.set(uploadId, {
          key: objectKey,
          sha256: String(req.headers["x-cos-meta-sha256"] ?? ""),
          contentType: String(req.headers["content-type"] ?? "application/octet-stream"),
          storageClass: String(req.headers["x-cos-storage-class"] ?? "STANDARD"),
          parts: new Map(),
        });
        res.writeHead(200, { "content-type": "application/xml" });
        res.end(
          `<InitiateMultipartUploadResult><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`,
        );
        return;
      }

      if (method === "PUT" && query.uploadId !== undefined && query.partNumber !== undefined) {
        const upload = activeUploads.get(query.uploadId);
        if (upload === undefined || upload.key !== objectKey) {
          res.writeHead(404, { "content-type": "application/xml" });
          res.end("<Error><Code>NoSuchUpload</Code></Error>");
          return;
        }
        const body = await readBody(req);
        const partNum = Number(query.partNumber);
        upload.parts.set(partNum, body);
        const etag = `"${createHash("md5").update(body).digest("hex")}"`;
        res.writeHead(200, { etag });
        res.end();
        return;
      }

      if (method === "POST" && query.uploadId !== undefined) {
        const upload = activeUploads.get(query.uploadId);
        await readBody(req);
        if (upload === undefined || upload.key !== objectKey) {
          res.writeHead(404, { "content-type": "application/xml" });
          res.end("<Error><Code>NoSuchUpload</Code></Error>");
          return;
        }
        const ordered = [...upload.parts.entries()].sort(([a], [b]) => a - b).map(([, buf]) => buf);
        const combined = Buffer.concat(ordered);
        const etag = `"${createHash("md5").update(combined).digest("hex")}-${String(ordered.length)}"`;
        objects.set(objectKey, {
          body: combined,
          sha256: upload.sha256,
          contentType: upload.contentType,
          storageClass: upload.storageClass,
          etag,
        });
        activeUploads.delete(query.uploadId);
        res.writeHead(200, { "content-type": "application/xml", etag });
        res.end(
          `<CompleteMultipartUploadResult><ETag>${etag}</ETag></CompleteMultipartUploadResult>`,
        );
        return;
      }

      if (method === "DELETE" && query.uploadId !== undefined) {
        activeUploads.delete(query.uploadId);
        abortedUploads.push(query.uploadId);
        res.writeHead(204);
        res.end();
        return;
      }

      if (method === "PUT") {
        const body = await readBody(req);
        const etag = `"${createHash("md5").update(body).digest("hex")}"`;
        const sha256 =
          String(req.headers["x-cos-meta-sha256"] ?? "") ||
          createHash("sha256").update(body).digest("hex");
        objects.set(objectKey, {
          body,
          sha256,
          contentType: String(req.headers["content-type"] ?? "application/octet-stream"),
          storageClass: String(req.headers["x-cos-storage-class"] ?? "STANDARD"),
          etag,
        });
        res.writeHead(200, { etag });
        res.end();
        return;
      }

      if (method === "DELETE") {
        objects.delete(objectKey);
        res.writeHead(204);
        res.end();
        return;
      }

      res.writeHead(405);
      res.end();
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${String(port)}`,
    objects,
    requests,
    abortedUploads,
    activeUploads,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
