import { Button, Dialog, Notice, TextArea } from "@nexus/ui-kit";
import { useEffect, useRef, useState } from "react";
import type { Explanation } from "../../lib/failure.ts";
import {
  lineEndingNote,
  normalizeDocText,
  restoreDocLineEndings,
  type DocContent,
  type DocEntry,
} from "../../lib/project-docs.ts";
import type { Done } from "../../lib/use-project-docs.ts";

/**
 * 看和改一个文本文件（设计 10「看和改文本」，规格 PD-34、PD-35、PD-49，2026-12-03 T-0092）：
 * 对话框里一个多行框是正文，「保存」点一下，整体覆盖。换行和 BOM 服务器原样来回；多行框把换行归一成 LF，
 * 所以比较有没有改动按归一后的文本，保存时按原文件的换行风格写回去（lib/project-docs.ts 的两个纯函数）；BOM 是正文的第一个字符，原样跟着回去。
 * 不是 UTF-8 的 422 在对话框里说清（服务器是权威：这里只按文件名猜了个大概才给「编辑」）。
 * 关闭钮在对话框里面、点得到，Esc 也能关；读、存的过程中关闭的入口一概不理。
 */
export function TextDialog({
  readText,
  writeText,
  entry,
  onClose,
}: {
  readText: (path: string) => Promise<Done<DocContent>>;
  writeText: (path: string, content: string) => Promise<Done<DocEntry>>;
  entry: DocEntry;
  onClose: () => void;
}) {
  const [content, setContent] = useState<string | undefined>(undefined);
  const [draft, setDraft] = useState("");
  const [failure, setFailure] = useState<Explanation | null>(null);
  const [pending, setPending] = useState(false);
  const inFlight = useRef(false);
  const dirty = content !== undefined && normalizeDocText(draft) !== normalizeDocText(content);
  // 换行会变的文件（混用、只有回车）在对话框里说一句：不改一个字时文件一个字节不变，改了保存才统一（2026-12-04 独立审查 D-05）。
  const lineNote = content !== undefined ? lineEndingNote(content) : null;

  useEffect(() => {
    let alive = true;
    void readText(entry.path).then((result) => {
      if (!alive) return;
      if (result.ok) {
        setContent(result.data.content);
        setDraft(result.data.content);
      } else setFailure(result.failure);
    });
    return () => {
      alive = false;
    };
    // 只在打开时读一次（entry.path 变了就是另一个文件，父组件按路径重挂）；readText 是个稳定的函数。
  }, [entry.path, readText]);

  const save = async (): Promise<void> => {
    if (inFlight.current || !dirty) return;
    inFlight.current = true;
    setPending(true);
    setFailure(null);
    const result = await writeText(entry.path, restoreDocLineEndings(draft, content ?? ""));
    inFlight.current = false;
    setPending(false);
    if (result.ok) onClose();
    else setFailure(result.failure);
  };
  const close = (): void => {
    if (!inFlight.current) onClose();
  };

  return (
    <Dialog
      title={entry.name}
      description="改完点「保存」，整体覆盖这个文件。"
      onClose={close}
      className="max-w-3xl"
      footer={
        <>
          <Button variant="secondary" onClick={close} disabled={pending}>
            关闭
          </Button>
          <Button onClick={() => void save()} disabled={pending || !dirty} aria-busy={pending}>
            {pending ? "正在保存…" : "保存"}
          </Button>
        </>
      }
    >
      {failure !== null ? (
        <Notice tone="error" title={failure.title} requestId={failure.requestId}>
          {failure.detail}
        </Notice>
      ) : null}
      <TextArea
        label="内容"
        value={draft}
        readOnly={content === undefined}
        spellCheck={false}
        wrap="off"
        className="min-h-72 font-mono text-ui"
        aria-busy={content === undefined}
        onChange={(event) => setDraft(event.target.value)}
      />
      {lineNote !== null ? <p className="mt-2 text-ink-2">{lineNote}</p> : null}
      {dirty ? <p className="mt-2 text-ink-2">有没保存的改动。</p> : null}
    </Dialog>
  );
}
