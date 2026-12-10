import { fail, type AppEnv } from "@nexus/http-kit";
import type { Context, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { faceBridgeErrorCodes } from "./codes.ts";
import { BRIDGE_HEADERS, precheckBridgeHeaders, verifyBridgeBodySignature } from "./hmac.ts";
import type { FaceBridgeService } from "./service.ts";

/**
 * 机间 HMAC-SHA256 + 300s 时间窗 + 原子 Nonce 防重放守卫（2026-12-10 T-0117，设计 2B §3.2）。
 * 严格夹在 accessGuard 与 jsonBodyGuard 之间：缺头/未知节点/超窗一律零读体回 401，随后经 256 KiB 限体后验签。
 */
export function createFaceBridgeM2mGuard(deps: { service: FaceBridgeService; now: () => Date }): {
  m2mGuard: MiddlewareHandler<AppEnv>;
  requirePeerNode: (c: Context<AppEnv>) => string;
} {
  const m2mPeerNode = new WeakMap<object, string>();
  const maxBodyBytes = deps.service.tuning.maxBodyBytes;

  const limitMiddleware = bodyLimit({
    maxSize: maxBodyBytes,
    onError: (c) =>
      fail(
        c,
        413,
        faceBridgeErrorCodes.payloadTooLarge,
        `跨面机间请求体超过上限（最大 ${String(maxBodyBytes)} 字节）`,
        { maxBytes: maxBodyBytes },
      ),
  });

  const m2mGuard: MiddlewareHandler<AppEnv> = async (c, next) => {
    const precheck = precheckBridgeHeaders({
      nodeHeader: c.req.header(BRIDGE_HEADERS.node),
      timestampHeader: c.req.header(BRIDGE_HEADERS.timestamp),
      nonceHeader: c.req.header(BRIDGE_HEADERS.nonce),
      signatureHeader: c.req.header(BRIDGE_HEADERS.signature),
      resolveSecret: (nodeId) => deps.service.resolvePeerSecret(nodeId),
      now: deps.now(),
    });
    if (!precheck.ok) {
      const code =
        precheck.reason === "signature_expired"
          ? faceBridgeErrorCodes.signatureExpired
          : faceBridgeErrorCodes.signatureInvalid;
      const message =
        precheck.reason === "signature_expired"
          ? "跨面机间请求时间戳超出 300 秒允许窗口"
          : "跨面机间签名头缺失或对端未授权";
      return fail(c, 401, code, message);
    }

    let bodyWithinLimit = false;
    const limitReply = await limitMiddleware(c, async () => {
      bodyWithinLimit = true;
    });
    if (!bodyWithinLimit) {
      return limitReply;
    }

    const rawBody = new Uint8Array(await c.req.arrayBuffer());
    if (rawBody.byteLength > maxBodyBytes) {
      return fail(
        c,
        413,
        faceBridgeErrorCodes.payloadTooLarge,
        `跨面机间请求体超过上限（最大 ${String(maxBodyBytes)} 字节）`,
        { maxBytes: maxBodyBytes },
      );
    }

    const sigOk = verifyBridgeBodySignature({
      secret: precheck.secret,
      method: c.req.method,
      path: c.req.path,
      timestampRaw: precheck.timestampRaw,
      nonce: precheck.nonce,
      rawBody,
      signatureHex: precheck.signatureHex,
    });
    if (!sigOk) {
      return fail(c, 401, faceBridgeErrorCodes.signatureInvalid, "跨面机间 HMAC 签名校验失败");
    }

    const freshNonce = await deps.service.tryRecordNonce(
      precheck.nodeId,
      precheck.nonce,
      precheck.nonceExpiresAt,
    );
    if (!freshNonce) {
      return fail(
        c,
        401,
        faceBridgeErrorCodes.replayDetected,
        "检测到窗口内重复的跨面机间请求随机数",
      );
    }

    m2mPeerNode.set(c, precheck.nodeId);
    return next();
  };

  const requirePeerNode = (c: Context<AppEnv>): string => {
    const peer = m2mPeerNode.get(c);
    if (peer === undefined) {
      throw new Error("跨面机间路由缺少 faceBridgeM2mGuard 验签上下文");
    }
    return peer;
  };

  return { m2mGuard, requirePeerNode };
}
