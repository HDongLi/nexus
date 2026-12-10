import { Button, ConfirmButton, InlineCode, Notice, StatusBadge } from "@nexus/ui-kit";
import { ChevronDown, ChevronRight, Pause, Square } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, callApi } from "../../lib/api.ts";
import { explainFailure, type Explanation } from "../../lib/failure.ts";
import { sessionStatusInfo, type Session } from "../../lib/sessions.ts";
import { useSessionTranscript } from "../../lib/use-session-transcript.ts";
import { Composer } from "../sessions/composer.tsx";
import { SessionEntryList } from "../sessions/session-entry-list.tsx";

export interface ExecutionStepDrawerProps {
  projectId: string;
  sessionId: string;
  session: Session | undefined;
  meId: string;
  onSessionChanged: (session: Session) => void;
  onSessionExpired: () => void;
}

/**
 * 默认折叠的无黑框「执行步骤流」抽屉（2026-12-10 T-0114 设计 1B §1.2、§4.2 ④）：
 * - 折叠态零挂载 `ExecutionStepStream`，对 `/transcript` 与 `/stream` 发出 **0** 请求；
 * - 头部常驻运行状态徽标、`打断` 与 8 秒两步确认 `停止` 按钮；
 * - 展开后按需懒订阅实时轨迹，复用 `SessionEntryList`（`StepPairCard` `callId` 工具配对卡，零黑框、零绝对路径）。
 */
export function ExecutionStepDrawer({
  projectId,
  sessionId,
  session,
  meId,
  onSessionChanged,
  onSessionExpired,
}: ExecutionStepDrawerProps) {
  const [open, setOpen] = useState(false);
  const [latestSummary, setLatestSummary] = useState<{ tool: string; line: string } | null>(null);
  const [pending, setPending] = useState(false);
  const [actionFailure, setActionFailure] = useState<Explanation | null>(null);
  const inFlight = useRef(false);

  const status =
    session !== undefined
      ? sessionStatusInfo(session)
      : { tone: "neutral" as const, label: "没起" };
  const canInterrupt = session?.status === "running" && session.working;
  const canStop = session !== undefined && session.status !== "stopped";

  const control = async (action: "interrupt" | "stop"): Promise<void> => {
    if (inFlight.current || sessionId === "") return;
    inFlight.current = true;
    setPending(true);
    const path =
      action === "interrupt"
        ? "/api/v1/projects/{projectId}/sessions/{sessionId}/interrupt"
        : "/api/v1/projects/{projectId}/sessions/{sessionId}/stop";
    const result = await callApi(() =>
      api.POST(path, { params: { path: { projectId, sessionId } } }),
    );
    inFlight.current = false;
    setPending(false);
    if (!result.ok) {
      if (result.failure.code === "auth_required") {
        onSessionExpired();
        return;
      }
      setActionFailure(explainFailure(result.failure, result.details));
      return;
    }
    setActionFailure(null);
    onSessionChanged(result.data.session);
  };

  return (
    <div className="rounded-control border border-border bg-fill">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((current) => !current)}
          className="flex min-w-0 flex-1 flex-wrap items-center gap-2 text-left"
        >
          {open ? (
            <ChevronDown aria-hidden="true" className="size-4 shrink-0 text-ink-3" />
          ) : (
            <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-ink-3" />
          )}
          <span className="text-ui font-medium text-foreground">执行步骤流</span>
          <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
          {latestSummary !== null ? (
            <span className="flex min-w-0 items-center gap-1.5 truncate text-caption text-ink-2">
              <InlineCode>{latestSummary.tool}</InlineCode>
              <span className="truncate font-mono">{latestSummary.line}</span>
            </span>
          ) : session !== undefined && session.lastSeq > 0 ? (
            <span className="text-caption text-ink-3">已记录 {String(session.lastSeq)} 步</span>
          ) : null}
        </button>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {canInterrupt ? (
            <Button
              key={`${sessionId}:interrupt`}
              variant="secondary"
              size="sm"
              disabled={pending}
              onClick={() => void control("interrupt")}
            >
              <Pause />
              打断
            </Button>
          ) : null}
          {canStop ? (
            <ConfirmButton
              key={`${sessionId}:stop`}
              variant="ghost"
              size="sm"
              confirmLabel="再点一次停止"
              confirmTitle="停止：终止当前沙盒代理进程，工作树与执行轨迹保留"
              disabled={pending}
              onConfirm={() => void control("stop")}
            >
              <Square />
              停止
            </ConfirmButton>
          ) : null}
        </div>
      </div>

      {actionFailure !== null ? (
        <div className="px-3 pb-2">
          <Notice tone="error" title={actionFailure.title} requestId={actionFailure.requestId}>
            {actionFailure.detail}
          </Notice>
        </div>
      ) : null}

      {open ? (
        <ExecutionStepStream
          projectId={projectId}
          sessionId={sessionId}
          session={session}
          meId={meId}
          onSessionChanged={onSessionChanged}
          onSessionExpired={onSessionExpired}
          onLatestTool={setLatestSummary}
        />
      ) : null}
    </div>
  );
}

function ExecutionStepStream({
  projectId,
  sessionId,
  session,
  meId,
  onSessionChanged,
  onSessionExpired,
  onLatestTool,
}: {
  projectId: string;
  sessionId: string;
  session: Session | undefined;
  meId: string;
  onSessionChanged: (session: Session) => void;
  onSessionExpired: () => void;
  onLatestTool: (summary: { tool: string; line: string } | null) => void;
}) {
  const transcript = useSessionTranscript(projectId, sessionId, onSessionChanged);

  useEffect(() => {
    for (let i = transcript.entries.length - 1; i >= 0; i--) {
      const entry = transcript.entries[i];
      if (entry?.kind === "tool_call" && entry.tool !== "") {
        onLatestTool({ tool: entry.tool, line: entry.text.split("\n")[0]?.trim() ?? "" });
        return;
      }
    }
  }, [transcript.entries, onLatestTool]);

  const fallbackSession: Session = session ?? {
    id: sessionId,
    projectId,
    kind: "sandbox",
    name: "",
    assistant: "",
    sandboxId: "",
    status: "stopped",
    working: false,
    createdById: null,
    createdAt: "",
    lastActivityAt: "",
    lastSeq: 0,
    lastExit: null,
    archivedAt: "",
  };

  return (
    <div className="border-t border-border bg-card">
      {transcript.streamBroken ? (
        <div className="px-4 pt-3">
          <Notice tone="info" title="实时连接断开，已切换轮询">
            步骤流每 2 秒同步一次，仍在正常收发。
          </Notice>
        </div>
      ) : null}
      <div
        aria-label="工位执行步骤流"
        className="max-h-96 space-y-2.5 overflow-y-auto bg-fill px-4 py-3"
      >
        <SessionEntryList
          transcript={transcript}
          meId={meId}
          emptyText="已就绪，在下方补充指令即可启动沙盒步骤。"
        />
      </div>
      <Composer
        projectId={projectId}
        session={fallbackSession}
        recordSent={transcript.recordSent}
        onSessionChanged={onSessionChanged}
        onSessionExpired={onSessionExpired}
      />
    </div>
  );
}
