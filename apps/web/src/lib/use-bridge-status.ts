import { useCallback, useMemo, useRef, useState } from "react";
import { api, callApi, type Outcome } from "./api.ts";
import {
  BRIDGE_DEFAULT_TARGET,
  canJumpToDevWorkbench,
  explainBridgeFailure,
  indexSyncedUsersById,
  openBlankBridgeTab,
  sanitizeBridgeTarget,
  settleBlankBridgeTab,
  type BridgeSsoTicketResult,
  type BridgeStatus,
  type BridgeSyncedUser,
  type BridgeSyncedUsersList,
} from "./face-bridge.ts";
import { useFaceMode } from "./face-mode.ts";
import type { Explanation } from "./failure.ts";
import { useCurrentUser, useExpireSession } from "./session.ts";
import { useDelayedFlag } from "./use-delayed-flag.ts";
import { useOutcome } from "./use-endpoint.ts";

export const bridgeStatusKey: readonly string[] = ["bridge", "status"];
export const bridgeSyncedUsersKey: readonly string[] = ["bridge", "synced-users"];

const EMPTY_SYNCED_USERS: readonly BridgeSyncedUser[] = [];
const EMPTY_SYNCED_MAP: ReadonlyMap<string, BridgeSyncedUser> = new Map();

const fetchBridgeStatus = (): Promise<Outcome<BridgeStatus>> =>
  callApi(() => api.GET("/api/v1/bridge/status"));

const fetchBridgeSyncedUsers = (): Promise<Outcome<BridgeSyncedUsersList>> =>
  callApi(() => api.GET("/api/v1/bridge/synced-users"));

/**
 * 查询当前节点跨面协同桥运行状态（2026-12-10 T-0118，设计 2B §5.1、§7.2）：
 * `GET /api/v1/bridge/status` 在 all / prod / dev 三面均挂载为 user 级，用于决定 Prod 跳转入口与 Dev 对端筛选。
 */
export function useBridgeStatus() {
  const me = useCurrentUser();
  const userId = me.data?.id ?? "";
  const enabled = me.data !== undefined;
  const query = useOutcome(
    [...bridgeStatusKey, userId],
    fetchBridgeStatus,
    undefined,
    enabled,
    60_000,
  );
  const status = query.data?.ok === true ? query.data.data : undefined;
  return {
    status,
    canJumpToDev: canJumpToDevWorkbench(status),
    isPending: enabled && query.isPending,
    refetch: query.refetch,
  };
}

/**
 * 查询跨面无口令同步人员来源清单（`GET /api/v1/bridge/synced-users`，仅 all / dev 挂载）：
 * 在 `prod` 面自动禁用查询以规避 404，供 `ProjectTeamDrawer` 与 `/people` 展示来源节点标签。
 */
export function useBridgeSyncedUsers() {
  const me = useCurrentUser();
  const faceMode = useFaceMode();
  const enabled = me.data !== undefined && faceMode !== "prod";
  const query = useOutcome(
    [...bridgeSyncedUsersKey],
    fetchBridgeSyncedUsers,
    undefined,
    enabled,
    30_000,
  );
  const syncedUsers = query.data?.ok === true ? query.data.data.users : EMPTY_SYNCED_USERS;
  const syncedByUserId = useMemo(
    () => (syncedUsers.length === 0 ? EMPTY_SYNCED_MAP : indexSyncedUsersById(syncedUsers)),
    [syncedUsers],
  );
  return {
    syncedUsers,
    syncedByUserId,
    isPending: enabled && query.isPending,
    refetch: query.refetch,
  };
}

export interface JumpToDevOptions {
  /** 为真时在点击同步帧先开空白新标签页，签票后导航或失败自动关窗（2026-12-12 T-0131 设计 §3）。 */
  readonly newTab?: boolean;
}

/**
 * `Prod` 面发起跨面单点换票动作（`POST /api/v1/bridge/sso-tickets`，2026-12-12 T-0131 设计 §3）：
 * - 默认同页跳转（供 `/apps` 页头「新建我的工程」）；
 * - `{ newTab: true }` 在点击事件同步帧内先调 `openBlankBridgeTab(window)` 防浏览器拦截，
 *   签票成功 `popup.location.replace`，签票失败立即 `popup.close()` 并在侧栏 `<aside>` 常显带 `requestId` 的 `Notice`。
 */
export function useJumpToDevWorkbench() {
  const bridge = useBridgeStatus();
  const expire = useExpireSession();
  const inFlight = useRef(false);
  const [jumping, setJumping] = useState(false);
  const [activeTargetPath, setActiveTargetPath] = useState<string | null>(null);
  const [failure, setFailure] = useState<Explanation | null>(null);
  const busy = useDelayedFlag(jumping);

  const jumpToDev = useCallback(
    async (nextPath: string = BRIDGE_DEFAULT_TARGET, options?: JumpToDevOptions): Promise<void> => {
      if (inFlight.current || !bridge.canJumpToDev) return;
      const safeNext = sanitizeBridgeTarget(nextPath);
      const useNewTab = options?.newTab === true;
      const popup = useNewTab ? openBlankBridgeTab(window) : null;
      inFlight.current = true;
      setJumping(true);
      setActiveTargetPath(safeNext);
      setFailure(null);

      let result: Outcome<BridgeSsoTicketResult>;
      try {
        result = await callApi(() =>
          api.POST("/api/v1/bridge/sso-tickets", { body: { nextPath: safeNext } }),
        );
      } catch {
        inFlight.current = false;
        setJumping(false);
        setActiveTargetPath(null);
        if (useNewTab) settleBlankBridgeTab(window, popup, { ok: false });
        return;
      }

      inFlight.current = false;
      setJumping(false);
      setActiveTargetPath(null);

      if (!result.ok) {
        if (useNewTab) {
          settleBlankBridgeTab(window, popup, { ok: false });
        }
        if (result.failure.code === "auth_required") {
          expire();
          return;
        }
        setFailure(explainBridgeFailure(result.failure, result.details));
        return;
      }

      if (useNewTab) {
        settleBlankBridgeTab(window, popup, {
          ok: true,
          redirectUrl: result.data.redirectUrl,
        });
        return;
      }
      window.location.assign(result.data.redirectUrl);
    },
    [bridge.canJumpToDev, expire],
  );

  return {
    status: bridge.status,
    canJumpToDev: bridge.canJumpToDev,
    jumping,
    busy,
    activeTargetPath,
    failure,
    clearFailure: () => setFailure(null),
    jumpToDev,
  };
}
