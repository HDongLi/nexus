import {
  Button,
  ConfirmButton,
  InlineCode,
  Notice,
  Panel,
  StatusBadge,
  type PanelProps,
} from "@nexus/ui-kit";
import { Paperclip } from "lucide-react";
import { useEffect, useRef } from "react";
import {
  canArchiveSession,
  formatSize,
  sessionStatusInfo,
  type Entry,
  type MessageSent,
  type Session,
} from "../../lib/sessions.ts";
import { formatLocalTime } from "../../lib/time.ts";
import type { TranscriptView } from "../../lib/use-session-transcript.ts";
import { Composer } from "./composer.tsx";

/**
 * 右侧的消息流加输入框（设计 04「页面」）。发送即见（A-71）：201 带回的条目直接画，
 * 不做乐观气泡；失败把话还回输入框、原因卡内常显；就绪不是连接中（A-73）。
 * 停止、重置、删除聊天位是两步确认（A-72、A-79）；全部自绘，不用浏览器原生对话框（实弹条款 2）。
 */

export interface MessageFlowProps extends PanelProps {
  projectId: string;
  session: Session;
  /** 当前登录人的编号：自己的消息靠右站。 */
  meId: string;
  transcript: TranscriptView & {
    loadOlder: () => Promise<void>;
    recordSent: (sent: MessageSent) => void;
  };
  /** 发送成功后接口带回的会话行，交给页面去刷清单缓存。 */
  onSessionChanged: (session: Session) => void;
  onSessionExpired: () => void;
  /** 会话级的动作（启动、停、打断、重置）由页面供：按钮在这里，行为在页面。 */
  onAction: (action: "start" | "stop" | "interrupt" | "reset") => Promise<boolean>;
  /**
   * 删掉这段聊天位（A-79，2026-12-01 T-0066）：接口是「收起」，只从清单里去掉，对话记录平台还留着。
   * 按钮只对聊天位出现（canArchiveSession）；和别的动作一样，行为在页面、锁用同一个 actionPending。
   */
  onArchive: () => Promise<boolean>;
  actionPending: boolean;
}

/** 说会话才有会话级的动作；沙盒会话的一生归沙盒面板管。 */
function sessionActions(session: Session): Array<"start" | "stop" | "interrupt" | "reset"> {
  if (session.kind === "sandbox") return [];
  const actions: Array<"start" | "stop" | "interrupt" | "reset"> = [];
  if (session.status === "stopped") actions.push("start");
  if (session.status !== "stopped") actions.push("stop");
  if (session.status === "running" && session.working) actions.push("interrupt");
  actions.push("reset");
  return actions;
}

const ACTION_LABELS = {
  start: "启动",
  stop: "停止会话",
  interrupt: "打断",
  reset: "重置会话",
} as const;

export function MessageFlow({
  projectId,
  session,
  meId,
  transcript,
  onSessionChanged,
  onSessionExpired,
  onAction,
  onArchive,
  actionPending,
  ...panel
}: MessageFlowProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  // 人在底部附近时新消息到了自动跟到底；往上翻了就不打扰。
  const pinnedRef = useRef(true);
  const firstPageRef = useRef(true);

  useEffect(() => {
    const el = scrollRef.current;
    if (el === null) return;
    const follow = firstPageRef.current || pinnedRef.current;
    firstPageRef.current = false;
    if (follow) el.scrollTop = el.scrollHeight;
  }, [transcript.entries.length, transcript.loading]);

  const onScroll = (): void => {
    const el = scrollRef.current;
    if (el !== null) {
      pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    }
  };

  const status = sessionStatusInfo(session);

  return (
    <Panel
      {...panel}
      className="flex min-h-0 flex-1 flex-col"
      bodyClassName="flex min-h-0 flex-1 flex-col p-0"
      title={
        <span className="flex items-center gap-2">
          {panel.title}
          <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
        </span>
      }
      actions={
        <span className="flex items-center gap-1.5">
          {sessionActions(session).map((action) =>
            // 停止与重置是两步确认（A-72）：第一下变成确认字样，8 秒不点第二下复原（2026-12-01 起，原 3 秒）。
            // 按会话编号加动作做键（2026-12-01 T-0066 审查）：头部这一排按钮是同一个实例伺候不同会话的，
            // 只按动作做键时，在甲上点的第一下切到乙还是确认态，第二下就落在乙头上。窗口从 3 秒改成 8 秒，
            // 这种误点变得更容易，所以和下面的「删除」一样按会话做键——换了一段会话就重新来。
            action === "stop" || action === "reset" ? (
              <ConfirmButton
                key={`${session.id}:${action}`}
                variant="ghost"
                size="sm"
                confirmLabel="再点一次确认"
                confirmTitle={`${ACTION_LABELS[action]}：${action === "stop" ? "会话进程会结束，轨迹保留" : "代理从空的上下文重新开始，轨迹保留"}`}
                disabled={actionPending}
                onConfirm={() => void onAction(action)}
              >
                {ACTION_LABELS[action]}
              </ConfirmButton>
            ) : (
              <Button
                key={`${session.id}:${action}`}
                variant="ghost"
                size="sm"
                disabled={actionPending}
                onClick={() => void onAction(action)}
              >
                {ACTION_LABELS[action]}
              </Button>
            ),
          )}
          {/* 删除只给聊天位（A-79）：放在最后一位，是最重的那一个。两步确认，后果一句照规格。
              按会话编号做键（2026-12-01 T-0066）：换了一段会话，确认态不跟着过去——在甲上点的第一下，
              不能到乙头上当第二下。 */}
          {canArchiveSession(session) ? (
            <ConfirmButton
              key={session.id}
              variant="ghost"
              size="sm"
              confirmLabel="再点一次删除"
              confirmTitle="删除：从清单里删掉；对话记录平台还留着"
              disabled={actionPending}
              onConfirm={() => void onArchive()}
            >
              删除
            </ConfirmButton>
          ) : null}
        </span>
      }
    >
      {transcript.streamBroken ? (
        <div className="px-5 pt-4">
          <Notice tone="info" title="实时连接断开，已切换轮询">
            消息每 2 秒对一次，仍在正常收发。
          </Notice>
        </div>
      ) : null}
      <div
        ref={scrollRef}
        onScroll={onScroll}
        className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-4"
        aria-label="消息流"
      >
        {transcript.failure !== null ? (
          <Notice
            tone="error"
            title={transcript.failure.title}
            requestId={transcript.failure.requestId}
          >
            {transcript.failure.detail}
          </Notice>
        ) : null}
        {transcript.loading ? <p className="text-ink-2">正在取对话……</p> : null}
        {!transcript.loading && transcript.entries.length === 0 && transcript.failure === null ? (
          // A-73：就绪不是连接中。没说过话就说已就绪，不显示「连接中」，也不反复重试。
          <div className="py-10 text-center">
            <p className="text-ink-2">已就绪，发第一条消息开始。</p>
          </div>
        ) : null}
        {transcript.hasMore ? (
          <div className="text-center">
            <Button
              variant="ghost"
              size="sm"
              disabled={transcript.loadingOlder}
              onClick={() => void transcript.loadOlder()}
            >
              {transcript.loadingOlder ? "正在取……" : "加载更早的消息"}
            </Button>
          </div>
        ) : null}
        {transcript.entries.map((entry) => (
          <EntryRow
            key={entry.seq}
            entry={entry}
            meId={meId}
            redactionCount={transcript.redactions.get(entry.seq)}
          />
        ))}
      </div>
      <Composer
        projectId={projectId}
        session={session}
        recordSent={transcript.recordSent}
        onSessionChanged={onSessionChanged}
        onSessionExpired={onSessionExpired}
      />
    </Panel>
  );
}

/** 轨迹的一条。种类不同画法不同；谁说的、什么时候，一行小字交代。 */
function EntryRow({
  entry,
  meId,
  redactionCount,
}: {
  entry: Entry;
  meId: string;
  redactionCount: number | undefined;
}) {
  const own = entry.kind === "user" && entry.senderId === meId;
  const stamp = (
    <time dateTime={entry.at} title={entry.at} className="text-caption text-ink-3">
      {formatLocalTime(entry.at)}
    </time>
  );
  if (entry.kind === "system") {
    return (
      <p className="px-6 text-center text-caption text-ink-3">
        {entry.text}
        {" · "}
        {stamp}
      </p>
    );
  }
  const body =
    entry.kind === "tool_call" || entry.kind === "tool_result" ? (
      <p className="font-mono text-caption whitespace-pre-wrap break-all text-ink-2">
        {entry.kind === "tool_call" && entry.tool !== "" ? (
          <>
            <InlineCode>{entry.tool}</InlineCode>
            {"\n"}
          </>
        ) : null}
        {entry.text}
      </p>
    ) : (
      <p className="text-body whitespace-pre-wrap break-words">{entry.text}</p>
    );
  const who =
    entry.kind === "user" ? (own ? "你" : "同事") : entry.kind === "assistant" ? "助手" : "思考";
  return (
    <div className={own ? "flex flex-col items-end" : "flex flex-col items-start"}>
      <p className="flex items-baseline gap-2 text-caption text-ink-3">
        <span>{who}</span>
        {stamp}
      </p>
      <div
        className={
          own
            ? "mt-1 max-w-2xl rounded-card bg-brand-soft px-4 py-2.5"
            : entry.kind === "assistant"
              ? "mt-1 max-w-2xl"
              : "mt-1 w-full"
        }
      >
        {body}
        {entry.truncated ? (
          <p className="mt-1 text-caption text-ink-3">内容过长，已截断。</p>
        ) : null}
        {entry.attachments.length > 0 ? (
          <ul className="mt-2 space-y-1">
            {entry.attachments.map((attachment) => (
              <li key={attachment.id} className="flex items-center gap-1.5 text-caption text-ink-2">
                <Paperclip aria-hidden="true" className="size-3.5 shrink-0" />
                {/* A-74：图的名字和大小，没有服务器路径——契约里本来就没有路径这个键。 */}
                <span className="truncate">{attachment.name}</span>
                <span className="shrink-0 text-ink-3">{formatSize(attachment.size)}</span>
              </li>
            ))}
          </ul>
        ) : null}
        {redactionCount !== undefined ? (
          // A-71 脱敏常显：画的就是脱敏版，这一行跟着这条消息常驻。
          <p className="mt-1 text-caption text-ink-2">已自动脱敏 {redactionCount} 项</p>
        ) : null}
      </div>
    </div>
  );
}
