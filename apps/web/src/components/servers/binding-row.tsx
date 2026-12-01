import type { ApiFailure, CallResult } from "@nexus/api-client";
import { Button, ConfirmButton, Notice, StatusBadge, Switch } from "@nexus/ui-kit";
import { useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, callApi, type Outcome } from "../../lib/api.ts";
import {
  preflightKey,
  shortReleaseCommit,
  versionMismatch,
  type Binding,
  type PreflightMode,
  type Release,
} from "../../lib/deploy.ts";
import { lastReleaseLabel } from "../../lib/deploy-outcome.ts";
import { explainFailure, type FailureDetails, type Explanation } from "../../lib/failure.ts";
import { useExpireSession } from "../../lib/session.ts";
import { usePreflight } from "../../lib/use-deploy-data.ts";
import { HealthDot } from "../deploy/health-dot.tsx";
import { ReleaseConfirm } from "./release-confirm.tsx";

/** 这一行上的动作：发布、回退谁都做得（规格 RL-34）；改自动发布、停用、恢复、移除只有管理员。 */
type Action = PreflightMode | "auto" | "enable" | "disable" | "remove";
const ACTION_LABEL: Record<Action, string> = {
  release: "发布",
  rollback: "回退",
  auto: "改自动发布",
  enable: "恢复",
  disable: "停用",
  remove: "移除绑定",
};
const ACTION_ORDER: readonly Action[] = [
  "release",
  "rollback",
  "auto",
  "disable",
  "enable",
  "remove",
];

const RELEASE_TITLE = "把默认分支此刻的最新提交发到这台服务器；健康检查不过时自动切回上一版";
const ROLLBACK_TITLE =
  "线上换回这台服务器上上一次发成的提交，并关掉这条绑定的自动发布；已经执行的迁移不倒退";
const REMOVE_TITLE = "只是不再往这台发：线上正在跑的那个工程不动，发布历史留着";
/**
 * 服务器拒绝发起的那两个码（规格错误码表里预期的拒绝都是它们：409 四个、422 一个）。确认卡正写着不能发的原因时，
 * 这两个码不再往行里多记一条红提示（2026-12-01 审查观察 (b)）；别的码照旧。
 */
const SAID_BY_CARD: ReadonlySet<number> = new Set([409, 422]);

export interface BindingRowProps {
  binding: Binding;
  projectName: string;
  /** 这条绑定上一次发布（lastReleaseId 非空才取；还没取到是 undefined）。 */
  lastRelease: Release | undefined;
  admin: boolean;
  /** 发起（或回退）成了：202 带回的那条交给页面，进度区盯上它。 */
  onStarted: (release: Release) => void;
  /** 改开关、停用、恢复成了：带回的那条换进绑定清单。 */
  onChanged: (binding: Binding) => void;
  onRemoved: (bindingId: string) => void;
}

/**
 * 绑定行（规格 RL-65 到 RL-67；设计 06b「页面」，2026-11-30 T-0053）：工程名、健康圆点（七种）、待发布徽标、
 * 发成的提交前七位（悬停给全的）、上一次发布的结果，加「发布」「回退」两个按钮。
 * 点第一下展开预检卡（常驻，不随按钮复原而收起）；预检在取的时候按钮按住，结果到了才起算复原的计时（8 秒）；第二下才发 POST。
 * 停用的绑定发布按钮点不动，行里常显一句。管理员另有自动发布开关、停用/恢复（点一下）、移除绑定（点两下）。
 * 失败按动作记（2026-11-30 审查 D-10）：新动作只顶掉同一个动作的旧提示，别的动作的失败留着。
 * 行是按绑定编号做键的组件：5 秒一轮的重画不打断这里的确认卡和在途状态。
 */
export function BindingRow({
  binding,
  projectName,
  lastRelease,
  admin,
  onStarted,
  onChanged,
  onRemoved,
}: BindingRowProps) {
  const expire = useExpireSession();
  const queryClient = useQueryClient();
  // 确认卡开着时记着是哪个模式；预检跟着它取。关了（null）就不再取。
  const [confirm, setConfirm] = useState<{ mode: PreflightMode } | null>(null);
  const [busy, setBusy] = useState<Action | null>(null);
  // 「移除绑定」在确认态里（2026-11-30 截图实弹）：红字的类名在确认态会盖掉 destructive 变体的白字，成了红底红字。
  const [removeArmed, setRemoveArmed] = useState(false);
  // 收起确认卡时让「发布」「回退」退出确认态：ConfirmButton 没有对外的复位口，换 key 让它重挂。
  // 不然卡没了、按钮在复原之前（8 秒内）还写着「确认发布」，点下去就把没看着内容的发布发了出去。
  const [armEpoch, setArmEpoch] = useState(0);
  const [failures, setFailures] = useState<Partial<Record<Action, Explanation>>>({});
  // 在途的标记：和界面上的锁分开，请求还没回来时第二次点击当场拒绝，不等界面重画。
  const inFlight = useRef(false);
  const mode = confirm?.mode ?? "release";
  const preflight = usePreflight(binding.id, mode, confirm !== null);
  const preflightLoading = confirm !== null && preflight.data === undefined;
  // 确认卡此刻开着、而且正写着不能发的原因（2026-12-01 审查观察 (b)）：记在 ref 里给「发布被拒」那一刻判。
  // 不用闭包里的 confirm、preflight：那是点下去那一刻的，请求在途时人可能已经把卡收起。副作用里写，不在渲染里写。
  const cardSaysBlocked = useRef(false);
  useEffect(() => {
    cardSaysBlocked.current =
      confirm !== null && preflight.data?.ok === true && !preflight.data.data.preflight.deployable;
  });

  const fail = (action: Action, failure: ApiFailure, details: FailureDetails): void =>
    setFailures((current) => ({ ...current, [action]: explainFailure(failure, details) }));
  const clear = (action: Action): void =>
    setFailures((current) => {
      const next = { ...current };
      delete next[action];
      return next;
    });

  /**
   * 发一个请求：在途时锁这一行，会话没了送回登录页，失败按动作记账。
   * unshown（可省）：回应用到了再判，真就不往行里记这一条（给「卡里已经说了」的那种失败用）。
   */
  async function run<T>(
    action: Action,
    call: () => Promise<CallResult & { data?: T }>,
    unshown?: (failure: ApiFailure) => boolean,
  ): Promise<Outcome<T> | null> {
    if (inFlight.current) return null;
    inFlight.current = true;
    setBusy(action);
    const result = await callApi(call);
    inFlight.current = false;
    setBusy(null);
    if (!result.ok && result.failure.code === "auth_required") {
      expire();
      return null;
    }
    if (!result.ok && unshown?.(result.failure) !== true)
      fail(action, result.failure, result.details);
    return result;
  }
  const bindingId = binding.id;

  const arm = (target: PreflightMode): void => {
    setConfirm({ mode: target });
    clear(target);
  };
  /** 人收起确认卡：卡和两个按钮的确认态一起收。 */
  const closeConfirm = (): void => {
    setConfirm(null);
    setArmEpoch((epoch) => epoch + 1);
  };

  /** 第二下才发（规格 RL-67）：预检还没到时不给点第二下——卡里还没东西给人看。 */
  const start = async (target: PreflightMode): Promise<void> => {
    if (preflightLoading) return;
    const result = await run(
      target,
      () =>
        api.POST(
          target === "release"
            ? "/api/v1/bindings/{bindingId}/releases"
            : "/api/v1/bindings/{bindingId}/rollback",
          { params: { path: { bindingId } } },
        ),
      // 服务器拒绝（409、422）而确认卡还开着、正写着不能发的原因：行里不再多一条红提示，卡已经说了（审查观察 (b)）。
      // 卡不在了、或者失败是别的码（500 之类）：照旧记、常显。
      (failure) => SAID_BY_CARD.has(failure.status) && cardSaysBlocked.current,
    );
    if (result === null) return;
    if (result.ok) {
      // 202：进度区盯上这一条，卡收起（它的内容说的是发起之前的事）。
      setConfirm(null);
      onStarted(result.data.release);
      return;
    }
    // 被拒（409、422）：服务器刚刚又预检了一遍、原因可能变了。卡留着，预检作废重取，原因逐条更新。
    void queryClient.invalidateQueries({ queryKey: preflightKey(bindingId, target) });
  };

  const toggleAuto = async (): Promise<void> => {
    const result = await run("auto", () =>
      api.PATCH("/api/v1/bindings/{bindingId}", {
        params: { path: { bindingId } },
        body: { autoRelease: !binding.autoRelease },
      }),
    );
    if (result?.ok) onChanged(result.data.binding);
  };
  const setEnabled = async (value: boolean): Promise<void> => {
    const result = await run(value ? "enable" : "disable", () =>
      api.POST(
        value ? "/api/v1/bindings/{bindingId}/enable" : "/api/v1/bindings/{bindingId}/disable",
        { params: { path: { bindingId } } },
      ),
    );
    if (result?.ok) onChanged(result.data.binding);
  };
  const remove = async (): Promise<void> => {
    setRemoveArmed(false);
    const result = await run("remove", () =>
      api.DELETE("/api/v1/bindings/{bindingId}", { params: { path: { bindingId } } }),
    );
    if (result?.ok) onRemoved(bindingId);
  };

  const locked = busy !== null;
  return (
    <li className="rounded-control border border-border px-3 py-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <HealthDot health={binding.health} lastHealthyAt={binding.lastHealthyAt} />
        <span className="min-w-0 max-w-full truncate font-medium text-foreground">
          {projectName}
        </span>
        {binding.ahead ? <StatusBadge tone="warn">待发布</StatusBadge> : null}
        <span className="text-caption text-ink-3">
          {binding.deployedCommit === "" ? (
            "还没发成过"
          ) : (
            <>
              发成的提交{" "}
              <code title={binding.deployedCommit} className="font-mono">
                {shortReleaseCommit(binding.deployedCommit)}
              </code>
            </>
          )}
        </span>
        {lastRelease !== undefined ? (
          <span className="text-caption text-ink-3" title={lastRelease.reason}>
            上一次发布：{lastReleaseLabel(lastRelease)}
          </span>
        ) : null}
        <span className="flex w-full items-center gap-1.5 md:ml-auto md:w-auto">
          <ConfirmButton
            key={`publish-${armEpoch}`}
            size="sm"
            variant="secondary"
            confirmLabel="确认发布"
            confirmTitle={RELEASE_TITLE}
            disabled={!binding.enabled || locked}
            holdArm={confirm?.mode === "release" && preflightLoading}
            onArm={() => arm("release")}
            onConfirm={() => void start("release")}
          >
            发布
          </ConfirmButton>
          {binding.deployedCommit !== "" ? (
            <ConfirmButton
              key={`rollback-${armEpoch}`}
              size="sm"
              variant="ghost"
              confirmLabel="确认回退"
              confirmTitle={ROLLBACK_TITLE}
              disabled={!binding.enabled || locked}
              holdArm={confirm?.mode === "rollback" && preflightLoading}
              onArm={() => arm("rollback")}
              onConfirm={() => void start("rollback")}
            >
              回退
            </ConfirmButton>
          ) : null}
        </span>
      </div>

      {admin ? (
        <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-2">
          <Switch
            label="自动发布"
            checked={binding.autoRelease}
            disabled={locked}
            onCheckedChange={() => void toggleAuto()}
          />
          <Button
            variant="ghost"
            size="sm"
            disabled={locked}
            onClick={() => void setEnabled(!binding.enabled)}
          >
            {binding.enabled ? "停用" : "恢复"}
          </Button>
          <ConfirmButton
            size="sm"
            {...(removeArmed ? {} : { className: "text-destructive" })}
            confirmLabel="再点一次确认移除"
            confirmTitle={REMOVE_TITLE}
            disabled={locked}
            onArm={() => setRemoveArmed(true)}
            onReset={() => setRemoveArmed(false)}
            onConfirm={() => void remove()}
          >
            移除绑定
          </ConfirmButton>
          {locked ? (
            <span className="inline-flex items-center gap-1 text-caption text-ink-3">
              <RefreshCw aria-hidden="true" className="size-3.5 animate-spin" />
              正在处理……
            </span>
          ) : null}
        </div>
      ) : null}

      {!binding.enabled ? (
        <p className="mt-1.5 text-ink-2">这条绑定已停用，恢复后才能发布</p>
      ) : null}
      {/* 那一句说现在的和发成那一刻的（2026-11-30 真机实弹后改：基准是发成时记下的自报版本，两个都照原文显示）。 */}
      {versionMismatch(binding) ? (
        <p className="mt-1.5 text-warning">
          运行的版本和发出去的不一致：线上自报的是 {binding.runningVersion}，发成的时候是{" "}
          {binding.deployedVersion}。
        </p>
      ) : null}
      {ACTION_ORDER.map((action) => {
        const failure = failures[action];
        return failure === undefined ? null : (
          <Notice
            key={action}
            tone="error"
            title={`${ACTION_LABEL[action]}没有成：${failure.title}`}
            requestId={failure.requestId}
            className="mt-2"
          >
            {failure.detail}
          </Notice>
        );
      })}
      {confirm !== null ? (
        <ReleaseConfirm mode={mode} outcome={preflight.data} onClose={closeConfirm} />
      ) : null}
    </li>
  );
}
