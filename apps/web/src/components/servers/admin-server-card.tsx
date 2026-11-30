import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState, type ReactNode } from "react";
import type { ApiFailure, CallResult } from "@nexus/api-client";
import { api, callApi, type Outcome } from "../../lib/api.ts";
import { explainFailure, type FailureDetails, type Explanation } from "../../lib/failure.ts";
import {
  serversListKey,
  settingsKey,
  verifyInfo,
  type Server,
  type ServerSettings,
  type VerifyNote,
} from "../../lib/servers.ts";
import { useExpireSession } from "../../lib/session.ts";
import { useEndpoint } from "../../lib/use-endpoint.ts";
import { ServerCard, type FailureNote } from "./server-card.tsx";
import { ServerDialog, type SavedStep } from "./server-dialog.tsx";

export interface AdminServerCardProps {
  server: Server;
  /** 绑定行（第二波）：原样递给卡。 */
  bindings?: ReactNode;
  /** 页面知道这台上有没有绑定：移除的第一下之后说得出「还有工程绑着」。 */
  hasBindings?: boolean | undefined;
  /** 四样存成了（编辑）：清单缓存里那一条跟着换。 */
  onChanged: (server: Server) => void;
  /** 移除成了：清单里这张卡消失。 */
  onRemoved: (serverId: string) => void;
}

/** 卡上的动作：失败按它记（2026-11-30 审查 D-10）。 */
type Action = "verify" | "remove";
const ACTION_LABEL: Record<Action, string> = { verify: "验证连接", remove: "移除" };

/**
 * 管理员那张卡取数、发请求的那一层（设计 06a「页面」，2026-11-30 T-0050）。
 * 只有管理员才挂载它：连接设置的取数和验证连接、移除、编辑那几条管理请求都住在这里，
 * 非管理员的页面挂的是不带这层的 ServerCard——那几条请求一条都不会发（规格 RL-06）。
 * 卡自己不取数（ServerCard 只负责画），所以 5 秒一轮的清单重取不会打断这里的在途状态。
 * 失败按动作记账：同一个动作再做一次才顶掉它上一次的提示，别的动作的失败留着（审查 D-10）。
 */
export function AdminServerCard({
  server,
  bindings,
  hasBindings,
  onChanged,
  onRemoved,
}: AdminServerCardProps) {
  const expire = useExpireSession();
  const queryClient = useQueryClient();
  // 这台的连接设置，进页面取一次：没探过的那台说得出「没配置」，编辑时用它预填。清单 5 秒一轮，它不跟着重取。
  const settings = useEndpoint(settingsKey(server.id), () =>
    api.GET("/api/v1/servers/{serverId}/settings", {
      params: { path: { serverId: server.id } },
    }),
  );
  const [verifying, setVerifying] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [removeArmed, setRemoveArmed] = useState(false);
  const [note, setNote] = useState<VerifyNote | null>(null);
  const [failures, setFailures] = useState<Partial<Record<Action, Explanation>>>({});
  const [editOpen, setEditOpen] = useState(false);
  // 在途的标记：和界面上的锁分开，请求还没回来时第二次点击当场拒绝，不等界面重画。
  const verifyInFlight = useRef(false);
  const removeInFlight = useRef(false);

  const settingsData = settings.data?.ok === true ? settings.data.data.settings : undefined;
  const settingsFailure =
    settings.data && !settings.data.ok
      ? explainFailure(settings.data.failure, settings.data.details)
      : null;

  const fail = (action: Action, failure: ApiFailure, details: FailureDetails): void =>
    setFailures((current) => ({ ...current, [action]: explainFailure(failure, details) }));
  const clear = (action: Action): void =>
    setFailures((current) => {
      const next = { ...current };
      delete next[action];
      return next;
    });

  /** 发管理员的请求：会话没了送回登录页。 */
  async function send<T>(
    call: () => Promise<CallResult & { data?: T }>,
  ): Promise<Outcome<T> | null> {
    const result = await callApi(call);
    if (!result.ok && result.failure.code === "auth_required") {
      expire();
      return null;
    }
    return result;
  }

  /** 验证连接（规格 RL-20）：按钮点一下，它什么都不改；结果常显在卡内，清单跟着重取、徽章跟着变。 */
  const verify = async (): Promise<void> => {
    if (verifyInFlight.current || removeInFlight.current) return;
    verifyInFlight.current = true;
    setVerifying(true);
    setNote(null);
    clear("verify");
    const result = await send(() =>
      api.POST("/api/v1/servers/{serverId}/verify", {
        params: { path: { serverId: server.id } },
      }),
    );
    verifyInFlight.current = false;
    setVerifying(false);
    if (result === null) return;
    // 通不通服务器都记了验活：让清单重取，徽章跟上。
    void queryClient.invalidateQueries({ queryKey: serversListKey });
    if (result.ok) {
      setNote(verifyInfo(result.data));
      return;
    }
    fail("verify", result.failure, result.details);
  };

  const remove = async (): Promise<void> => {
    if (removeInFlight.current || verifyInFlight.current) return;
    removeInFlight.current = true;
    setRemoving(true);
    setRemoveArmed(false);
    clear("remove");
    const result = await send(() =>
      api.DELETE("/api/v1/servers/{serverId}", { params: { path: { serverId: server.id } } }),
    );
    removeInFlight.current = false;
    setRemoving(false);
    if (result === null) return;
    if (result.ok) {
      onRemoved(server.id);
      return;
    }
    // 还有工程绑着（servers_has_bindings）之类的拒绝：原因常显在卡内，卡还在。
    fail("remove", result.failure, result.details);
  };

  /** 编辑对话框每存成一步：服务器那条交给页面换清单，设置写回这台的那份缓存。 */
  const onSaved = (saved: SavedStep): void => {
    if (saved.kind === "server") {
      onChanged(saved.server);
    } else {
      const next: Outcome<{ settings: ServerSettings }> = {
        ok: true,
        data: { settings: saved.settings },
      };
      queryClient.setQueryData(settingsKey(saved.serverId), next);
    }
    // 档案变了（含清掉）服务器会把验活复位成 unknown，更新时间也变了：清单重取，徽章跟上。
    void queryClient.invalidateQueries({ queryKey: serversListKey });
  };

  const notes: FailureNote[] = [];
  for (const action of ["verify", "remove"] as const) {
    const failure = failures[action];
    if (failure !== undefined) notes.push({ action: ACTION_LABEL[action], failure });
  }

  return (
    <>
      <ServerCard
        server={server}
        admin
        settings={settingsData}
        bindings={bindings}
        note={note}
        failures={notes}
        settingsFailure={settingsFailure}
        removeArmed={removeArmed}
        hasBindings={hasBindings}
        canEdit={settingsData !== undefined}
        verifying={verifying}
        removing={removing}
        onVerify={() => void verify()}
        onEdit={() => setEditOpen(true)}
        onRemove={() => void remove()}
        onRemoveArm={() => setRemoveArmed(true)}
        onRemoveReset={() => setRemoveArmed(false)}
      />
      {editOpen && settingsData !== undefined ? (
        <ServerDialog
          mode="edit"
          server={server}
          settings={settingsData}
          onClose={() => setEditOpen(false)}
          onSaved={onSaved}
          onDone={() => setEditOpen(false)}
          onSessionExpired={() => {
            setEditOpen(false);
            expire();
          }}
        />
      ) : null}
    </>
  );
}
