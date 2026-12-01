import {
  Button,
  ConfirmButton,
  InlineCode,
  Notice,
  Panel,
  StatusBadge,
  buttonClass,
} from "@nexus/ui-kit";
import { Link } from "@tanstack/react-router";
import { FlaskConical, RefreshCw } from "lucide-react";
import { useRef, useState } from "react";
import { api, callApi } from "../../lib/api.ts";
import { explainFailure, type Explanation } from "../../lib/failure.ts";
import { shortCommit } from "../../lib/projects.ts";
import {
  activeSandboxes,
  aheadBehindLine,
  quotaLine,
  sandboxStateInfo,
  type Sandbox,
} from "../../lib/sessions.ts";
import { useDelayedFlag } from "../../lib/use-delayed-flag.ts";

/**
 * 沙盒面板（设计 04「页面」）：在役沙盒、各自状态徽章、合入/废弃按钮、配额余量。
 * 合入与废弃都是两步确认（A-72）；被强制闸拦下的废弃给「强制废弃」，也要两步。
 * 平时的「废弃」和「合入」是同一种按钮（secondary，2026-12-01 T-0066：试用实弹说它是浅色小字、
 * 看不出是按钮；规格 A-79），确认态照旧换成危险色。
 * 失败按沙盒记账、常显在那一行下面（规格 G-41 的行级口径）。全程自绘，不用原生对话框。
 * 标题行右侧有去队列页的入口（设计 05「入口」，2026-11-29 第 5 片）：队列的任务和沙盒要对着看。
 */

const TASK_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;
const TASK_RULE = "名字是 1 到 40 个字母、数字、短横线或下划线";

export interface SandboxPanelProps {
  projectId: string;
  sandboxes: Sandbox[] | undefined;
  quota: number | undefined;
  /** 建了、合了、废了之后刷清单：沙盒和会话两个清单都在页面那头刷。 */
  onRefresh: () => void;
  /** 跳到这个沙盒的会话（冲突的解法派在会话里，得回去看）。 */
  onOpenSession: (sessionId: string) => void;
  /**
   * 废弃成了（2026-12-01 T-0066）：后端在这次请求里连带收起了它的会话（A-57 勘误、A-77），
   * 会话那一侧的收尾——清单里去掉它、选中回到主会话——由页面做。带的是那个会话的编号。
   */
  onDiscarded: (sessionId: string) => void;
  onSessionExpired: () => void;
}

export function SandboxPanel({
  projectId,
  sandboxes,
  quota,
  onRefresh,
  onOpenSession,
  onDiscarded,
  onSessionExpired,
}: SandboxPanelProps) {
  const [task, setTask] = useState("");
  const [taskError, setTaskError] = useState<string | undefined>(undefined);
  const [formFailure, setFormFailure] = useState<Explanation | null>(null);
  const [creating, setCreating] = useState(false);
  const creatingBusy = useDelayedFlag(creating);
  const [rowFailures, setRowFailures] = useState<Record<string, Explanation>>({});
  /** 被强制闸拦过的沙盒：给「强制废弃」的第二道门。 */
  const [forced, setForced] = useState<Record<string, true>>({});
  const [pendingId, setPendingId] = useState<string | null>(null);
  const inFlight = useRef(false);

  const create = async (): Promise<void> => {
    if (inFlight.current) return;
    if (!TASK_PATTERN.test(task)) {
      setTaskError(TASK_RULE);
      setFormFailure(null);
      return;
    }
    setTaskError(undefined);
    setFormFailure(null);
    inFlight.current = true;
    setCreating(true);
    const result = await callApi(() =>
      api.POST("/api/v1/projects/{projectId}/sandboxes", {
        params: { path: { projectId } },
        body: { task },
      }),
    );
    inFlight.current = false;
    setCreating(false);
    if (!result.ok) {
      if (result.failure.code === "auth_required") {
        onSessionExpired();
        return;
      }
      const text = explainFailure(result.failure, result.details);
      // 名字撞了是字段的事：挨着输入框说（规格 G-41 的口径）。
      if (result.failure.code === "sessions_name_taken") {
        setTaskError(text.title);
        return;
      }
      setFormFailure(text);
      return;
    }
    // 201 建成了；200 回的是已有的在役同名沙盒（A-46），一样算数。
    setTask("");
    onRefresh();
  };

  const merge = async (sandboxId: string): Promise<void> => {
    setPendingId(sandboxId);
    setRowFailures((current) => {
      const next = { ...current };
      delete next[sandboxId];
      return next;
    });
    const result = await callApi(() =>
      api.POST("/api/v1/projects/{projectId}/sandboxes/{sandboxId}/merge", {
        params: { path: { projectId, sandboxId } },
      }),
    );
    setPendingId(null);
    if (!result.ok) {
      if (result.failure.code === "auth_required") {
        onSessionExpired();
        return;
      }
      setRowFailures((current) => ({
        ...current,
        [sandboxId]: explainFailure(result.failure, result.details),
      }));
      onRefresh();
      return;
    }
    onRefresh();
  };

  const discard = async (sandboxId: string, sessionId: string, force: boolean): Promise<void> => {
    setPendingId(sandboxId);
    const result = await callApi(() =>
      api.POST("/api/v1/projects/{projectId}/sandboxes/{sandboxId}/discard", {
        params: { path: { projectId, sandboxId } },
        body: force ? { force: true } : {},
      }),
    );
    setPendingId(null);
    if (!result.ok) {
      if (result.failure.code === "auth_required") {
        onSessionExpired();
        return;
      }
      if (result.failure.code === "sessions_sandbox_unmerged") {
        // 强制闸（A-58）：这一下什么都没动。开「强制废弃」的门，话常显在行下。
        setForced((current) => ({ ...current, [sandboxId]: true }));
      }
      setRowFailures((current) => ({
        ...current,
        [sandboxId]: explainFailure(result.failure, result.details),
      }));
      return;
    }
    setRowFailures((current) => {
      const next = { ...current };
      delete next[sandboxId];
      return next;
    });
    // 废弃成了：后端在这次请求里把它的会话也收起了（A-57 勘误、A-77）。沙盒和会话两个清单照旧重取；
    // 会话那一侧的收尾交给页面——它知道选中的是不是那段会话。
    onRefresh();
    onDiscarded(sessionId);
  };

  const active = sandboxes !== undefined ? activeSandboxes(sandboxes) : undefined;
  const merged = sandboxes?.filter((box) => box.state === "merged") ?? [];

  return (
    <Panel
      title="沙盒"
      icon={<FlaskConical />}
      aria-label="沙盒面板"
      actions={
        <span className="flex items-center gap-2">
          <span className="text-caption text-ink-3">
            {quota !== undefined && active !== undefined ? quotaLine(quota, active.length) : null}
          </span>
          <Link
            to="/projects/$projectId/queue"
            params={{ projectId }}
            className={buttonClass({ variant: "ghost", size: "sm" })}
          >
            任务队列
          </Link>
        </span>
      }
      bodyClassName="space-y-4"
    >
      <div>
        <p className="pb-1.5 text-caption text-ink-3">按任务名开一个工作树和它自己的会话。</p>
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1 space-y-1">
            <input
              aria-label="任务名"
              value={task}
              placeholder="task-name"
              spellCheck={false}
              autoCapitalize="none"
              onChange={(event) => {
                setTask(event.target.value);
                if (taskError !== undefined) setTaskError(undefined);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void create();
                }
              }}
              className="h-9 w-full rounded-control border border-input bg-card px-3 font-mono text-ui text-foreground outline-none transition-colors placeholder:text-ink-4 hover:border-border-strong focus:border-primary/60 focus:ring-2 focus:ring-ring/40"
            />
            {taskError !== undefined ? (
              <p role="alert" className="text-destructive">
                {taskError}
              </p>
            ) : null}
          </div>
          <Button onClick={() => void create()} disabled={creating} aria-busy={creating}>
            {creatingBusy ? "正在开…" : "开沙盒"}
          </Button>
        </div>
        {formFailure !== null ? (
          <div className="pt-2">
            <Notice tone="error" title={formFailure.title} requestId={formFailure.requestId}>
              {formFailure.detail}
            </Notice>
          </div>
        ) : null}
      </div>

      {active === undefined ? <p className="text-ink-2">正在取沙盒……</p> : null}
      {active !== undefined && active.length === 0 && merged.length === 0 ? (
        <p className="text-ink-2">还没有沙盒。给一个任务名，开第一个。</p>
      ) : null}
      {active !== undefined && (
        <ul className="space-y-3" aria-label="在役沙盒">
          {active.map((box) => (
            <li key={box.id}>
              <SandboxRow
                box={box}
                pending={pendingId === box.id}
                forced={forced[box.id] === true}
                failure={rowFailures[box.id]}
                onMerge={() => void merge(box.id)}
                onDiscard={(force) => void discard(box.id, box.sessionId, force)}
                onOpenSession={() => onOpenSession(box.sessionId)}
              />
            </li>
          ))}
        </ul>
      )}
      {merged.length > 0 ? (
        <div className="space-y-3">
          <p className="text-caption text-ink-3">已合入（名字还占着，废弃后才能再用）：</p>
          <ul className="space-y-3" aria-label="已合入的沙盒">
            {merged.map((box) => (
              <li key={box.id}>
                <SandboxRow
                  box={box}
                  pending={pendingId === box.id}
                  forced={forced[box.id] === true}
                  failure={rowFailures[box.id]}
                  onMerge={() => void merge(box.id)}
                  onDiscard={(force) => void discard(box.id, box.sessionId, force)}
                  onOpenSession={() => onOpenSession(box.sessionId)}
                />
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </Panel>
  );
}

/** 一个沙盒的卡：任务名、状态徽章、与默认分支的差、合入/废弃/看会话。 */
function SandboxRow({
  box,
  pending,
  forced,
  failure,
  onMerge,
  onDiscard,
  onOpenSession,
}: {
  box: Sandbox;
  pending: boolean;
  forced: boolean;
  failure: Explanation | undefined;
  onMerge: () => void;
  onDiscard: (force: boolean) => void;
  onOpenSession: () => void;
}) {
  const state = sandboxStateInfo(box.state);
  return (
    <div className="rounded-card border border-border px-3 py-2.5">
      <p className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-ui font-medium">{box.task}</span>
        <StatusBadge tone={state.tone}>{state.label}</StatusBadge>
        <span className="text-caption text-ink-3">{aheadBehindLine(box)}</span>
      </p>
      {box.state === "merged" && box.mergeCommit !== null ? (
        <p className="mt-1 text-caption text-ink-3">
          合并提交 <InlineCode>{shortCommit(box.mergeCommit)}</InlineCode>
        </p>
      ) : null}
      {box.state === "conflict" ? (
        <p className="mt-1 text-caption text-ink-3">
          默认分支没有动。解冲突的指令已派给它的会话，处理完再合入一次。
        </p>
      ) : null}
      {failure !== undefined ? (
        <div className="pt-2">
          <Notice tone="error" title={failure.title} requestId={failure.requestId}>
            {failure.detail}
          </Notice>
        </div>
      ) : null}
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <Button variant="ghost" size="sm" onClick={onOpenSession}>
          看会话
        </Button>
        {box.state !== "merged" ? (
          <ConfirmButton
            variant="secondary"
            size="sm"
            confirmLabel="再点一次合入"
            confirmTitle="合入：把任务分支并进默认分支；撞冲突会整体撤回，默认分支不动"
            disabled={pending}
            onConfirm={onMerge}
          >
            合入
          </ConfirmButton>
        ) : null}
        {forced ? (
          <ConfirmButton
            variant="destructive"
            size="sm"
            confirmLabel="再点一次强制废弃"
            confirmTitle="强制废弃：工作树、分支和没收尾的活都会删掉，找不回来"
            disabled={pending}
            onConfirm={() => onDiscard(true)}
          >
            强制废弃
          </ConfirmButton>
        ) : (
          <ConfirmButton
            // 平时和「合入」同一种按钮（2026-12-01 T-0066，A-79）：从前的 ghost 是浅色小字，看不出能点。
            variant="secondary"
            size="sm"
            confirmLabel="再点一次废弃"
            confirmTitle="废弃：任务分支和工作树会删掉，找不回来"
            disabled={pending}
            onConfirm={() => onDiscard(false)}
          >
            废弃
          </ConfirmButton>
        )}
        {pending ? (
          <span className="inline-flex items-center gap-1 text-caption text-ink-3">
            <RefreshCw aria-hidden="true" className="size-3.5 animate-spin" />
            正在处理……
          </span>
        ) : null}
      </div>
    </div>
  );
}
