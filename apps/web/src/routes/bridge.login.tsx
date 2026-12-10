import { Notice, buttonClass } from "@nexus/ui-kit";
import { useQueryClient } from "@tanstack/react-query";
import { Link, createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { BrandMark } from "../components/brand-mark.tsx";
import { api, callApi, type Outcome } from "../lib/api.ts";
import { BRIDGE_LOGIN_PATH, LOGIN_PATH, loginSearch } from "../lib/auth-gate.ts";
import {
  BRIDGE_DEFAULT_TARGET,
  explainBridgeFailure,
  isPlausibleBridgeTicket,
  parseBridgeLoginHash,
  sanitizeBridgeTarget,
  type BridgeHashPayload,
  type BridgeSsoExchangeResult,
} from "../lib/face-bridge.ts";
import type { Explanation } from "../lib/failure.ts";
import { signedIn } from "../lib/session.ts";

let pendingHashCapture: BridgeHashPayload | null = null;
const inFlightExchanges = new Map<string, Promise<Outcome<BridgeSsoExchangeResult>>>();

const MISSING_TICKET_FAILURE: Explanation = {
  title: "未检测到有效的单点登录票据",
  detail:
    "地址中缺少一次性换票参数，或刷新页面后票据已被清除。请返回生产面重新点击「前往研发工作台」，或直接登录研发工作台。",
};

/**
 * 首帧同步提取 `window.location.hash` 中的 `ticket` 与 `next`，并立即执行 `history.replaceState` 剥离片段：
 * 杜绝一次性票据残留在地址栏、浏览器历史或后续请求头中；同时兼容 React StrictMode 首帧双次同步渲染。
 */
function captureBridgeHashOnFirstFrame(): BridgeHashPayload {
  if (typeof window === "undefined") {
    return { ticket: "", nextPath: BRIDGE_DEFAULT_TARGET };
  }
  if (window.location.hash !== "" || window.location.search !== "") {
    pendingHashCapture = parseBridgeLoginHash(window.location.hash);
    window.history.replaceState(null, "", BRIDGE_LOGIN_PATH);
    return pendingHashCapture;
  }
  return pendingHashCapture ?? { ticket: "", nextPath: BRIDGE_DEFAULT_TARGET };
}

function exchangeTicketOnce(ticket: string): Promise<Outcome<BridgeSsoExchangeResult>> {
  const existing = inFlightExchanges.get(ticket);
  if (existing !== undefined) return existing;
  const request = callApi(() =>
    api.POST("/api/v1/bridge/sso-exchange", { body: { ticket } }),
  ).finally(() => {
    inFlightExchanges.delete(ticket);
  });
  inFlightExchanges.set(ticket, request);
  return request;
}

export const Route = createFileRoute("/bridge/login")({
  head: () => ({ meta: [{ title: "跨面免密跳转 · nexus" }] }),
  component: BridgeLoginPage,
});

function BridgeLoginPage() {
  const [capture] = useState<BridgeHashPayload>(captureBridgeHashOnFirstFrame);
  const validTicket = isPlausibleBridgeTicket(capture.ticket);
  const [failure, setFailure] = useState<Explanation | null>(() =>
    validTicket ? null : MISSING_TICKET_FAILURE,
  );
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  useEffect(() => {
    pendingHashCapture = null;
    if (!validTicket) {
      setFailure(MISSING_TICKET_FAILURE);
      return;
    }
    let cancelled = false;
    void exchangeTicketOnce(capture.ticket).then(async (result) => {
      if (cancelled) return;
      if (!result.ok) {
        setFailure(explainBridgeFailure(result.failure, result.details));
        return;
      }
      signedIn(queryClient, result.data.user);
      const target = sanitizeBridgeTarget(result.data.nextPath || capture.nextPath);
      await navigate({ href: target, replace: true });
    });
    return () => {
      cancelled = true;
    };
  }, [capture.nextPath, capture.ticket, navigate, queryClient, validTicket]);

  return (
    <main className="flex min-h-dvh flex-col items-center bg-background px-4 py-8">
      <div className="my-auto w-full max-w-sm rounded-card bg-card p-8 shadow-soft">
        <BrandMark className="size-8" strokeWidth={2.25} />
        <h1 className="mt-5 text-title font-semibold tracking-tight text-foreground">
          {failure === null ? "正在进入研发工作台" : "跨面免密登录未完成"}
        </h1>
        {failure === null ? (
          <p className="mt-3 text-ui text-ink-2">
            正在核验来自生产面的一次性登录票据并建立研发会话，请稍候……
          </p>
        ) : (
          <>
            <Notice
              className="mt-6"
              tone="error"
              title={failure.title}
              requestId={failure.requestId}
            >
              {failure.detail}
            </Notice>
            <div className="mt-6">
              <Link
                to={LOGIN_PATH}
                search={loginSearch(capture.nextPath)}
                className={buttonClass(undefined, "w-full")}
              >
                前往登录页
              </Link>
            </div>
          </>
        )}
      </div>
    </main>
  );
}
