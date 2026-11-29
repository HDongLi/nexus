import { Button, Notice } from "@nexus/ui-kit";
import { Paperclip, SendHorizontal, X } from "lucide-react";
import { useRef, useState, type KeyboardEvent } from "react";
import { api, callApi } from "../../lib/api.ts";
import { explainFailure, type Explanation } from "../../lib/failure.ts";
import {
  formatSize,
  messageTooLong,
  type Attachment,
  type MessageSent,
  type Session,
} from "../../lib/sessions.ts";
import { useDelayedFlag } from "../../lib/use-delayed-flag.ts";

/**
 * 消息输入框（设计 04「页面」）：附件先传（201 拿编号）、发送时带编号；
 * 发送即见（A-71）——201 带回的条目直接画，失败话还回框里、原因卡内常显。
 * 从 message-flow.tsx 拆出来只因为铁律 8 的行数上限（2026-11-29）。
 */

/** 输入框：附件先传（201 拿编号），发送时带编号。失败话还回框里、原因常显（A-71）。 */
export function Composer({
  projectId,
  session,
  recordSent,
  onSessionChanged,
  onSessionExpired,
}: {
  projectId: string;
  session: Session;
  recordSent: (sent: MessageSent) => void;
  onSessionChanged: (session: Session) => void;
  onSessionExpired: () => void;
}) {
  const [text, setText] = useState("");
  const [pendingAttachments, setPendingAttachments] = useState<Attachment[]>([]);
  const [failure, setFailure] = useState<Explanation | null>(null);
  const [sending, setSending] = useState(false);
  const [uploading, setUploading] = useState(false);
  const busy = useDelayedFlag(sending);
  const inFlight = useRef(false);

  const upload = async (files: FileList): Promise<void> => {
    setUploading(true);
    for (const file of Array.from(files)) {
      // multipart 的形状在生成的类型里是 string（binary），实传 FormData：客户端认得它并原样交给浏览器。
      const form = new FormData();
      form.append("file", file, file.name);
      const result = await callApi(() =>
        api.POST("/api/v1/projects/{projectId}/attachments", {
          params: { path: { projectId } },
          body: form as unknown as { file: string },
        }),
      );
      if (!result.ok) {
        if (result.failure.code === "auth_required") {
          setUploading(false);
          onSessionExpired();
          return;
        }
        setFailure(explainFailure(result.failure, result.details));
        break;
      }
      setPendingAttachments((current) => [...current, result.data.attachment]);
    }
    setUploading(false);
  };

  const submit = async (): Promise<void> => {
    if (inFlight.current) return;
    if (text.trim() === "") {
      setFailure({ title: "先写点什么", detail: "消息不能是空的。" });
      return;
    }
    if (messageTooLong(text)) {
      setFailure({ title: "消息太长", detail: "一条消息最多 20000 个字。" });
      return;
    }
    setFailure(null);
    inFlight.current = true;
    setSending(true);
    const result = await callApi(() =>
      api.POST("/api/v1/projects/{projectId}/sessions/{sessionId}/messages", {
        params: { path: { projectId, sessionId: session.id } },
        body: {
          text,
          ...(pendingAttachments.length > 0
            ? { attachments: pendingAttachments.map((attachment) => attachment.id) }
            : {}),
        },
      }),
    );
    inFlight.current = false;
    setSending(false);
    if (!result.ok) {
      if (result.failure.code === "auth_required") {
        onSessionExpired();
        return;
      }
      // 话留在输入框里（A-71）：清空只在成功之后。
      setFailure(explainFailure(result.failure, result.details));
      return;
    }
    setText("");
    setPendingAttachments([]);
    recordSent(result.data);
    onSessionChanged(result.data.session);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    // Enter 发送，Shift+Enter 换行；输入法拼字中的回车不算（isComposing）。
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void submit();
    }
  };

  return (
    <div className="border-t border-border px-4 py-3">
      {failure !== null ? (
        <div className="pb-2">
          <Notice tone="error" title={failure.title} requestId={failure.requestId}>
            {failure.detail}
          </Notice>
        </div>
      ) : null}
      {pendingAttachments.length > 0 ? (
        <ul className="flex flex-wrap gap-2 pb-2">
          {pendingAttachments.map((attachment) => (
            <li
              key={attachment.id}
              className="flex items-center gap-1.5 rounded-control bg-fill px-2.5 py-1 text-caption text-ink-2"
            >
              <Paperclip aria-hidden="true" className="size-3.5 shrink-0" />
              <span className="max-w-48 truncate">{attachment.name}</span>
              <span className="shrink-0 text-ink-3">{formatSize(attachment.size)}</span>
              <button
                type="button"
                aria-label={`移除附件 ${attachment.name}`}
                className="shrink-0 rounded-control p-0.5 text-ink-3 hover:bg-fill-strong hover:text-foreground"
                onClick={() =>
                  setPendingAttachments((current) =>
                    current.filter((row) => row.id !== attachment.id),
                  )
                }
              >
                <X className="size-3.5" />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="flex items-end gap-2">
        <label
          className="flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-control border border-border-strong text-ink-2 hover:bg-fill"
          title="传附件"
        >
          <Paperclip className="size-4" />
          <span className="sr-only">传附件</span>
          <input
            type="file"
            multiple
            className="sr-only"
            aria-label="选附件"
            onChange={(event) => {
              if (event.target.files !== null) void upload(event.target.files);
              event.target.value = "";
            }}
          />
        </label>
        <textarea
          aria-label="消息"
          rows={2}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={onKeyDown}
          placeholder="发消息给助手；Enter 发送，Shift+Enter 换行"
          className="min-h-9 flex-1 resize-y rounded-control border border-input bg-card px-3 py-2 text-ui text-foreground outline-none transition-colors placeholder:text-ink-4 hover:border-border-strong focus:border-primary/60 focus:ring-2 focus:ring-ring/40"
        />
        <Button onClick={() => void submit()} disabled={sending || uploading} aria-busy={sending}>
          <SendHorizontal />
          {busy ? "发送中…" : "发送"}
        </Button>
      </div>
    </div>
  );
}
