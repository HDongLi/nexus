import { ConfirmButton, buttonClass } from "@nexus/ui-kit";
import { File, Folder } from "lucide-react";
import { useState, type DragEvent } from "react";
import type { Explanation } from "../../lib/failure.ts";
import { isTextDoc, type DocEntry } from "../../lib/project-docs.ts";
import { formatSize } from "../../lib/sessions.ts";
import { formatLocalTime } from "../../lib/time.ts";
import { InlineNameInput } from "./inline-name-input.tsx";
import { DOC_ENTRY_DRAG_TYPE } from "./drop-panel.tsx";

/**
 * 条目区的一行（设计 10「条目区」，规格 PD-25、PD-32、PD-53，2026-12-03 T-0092）：名字、大小、修改时间、动作。
 * 宽窗口是一行四格；窄窗口折成一列（大小和时间挪到名字下面），同一份标记，只靠断点类切换。
 * 改名是行内输入（名字预填，只改最后一段）；删除走两击确认钮：第一下换字样并在行里常显一句后果，8 秒内没第二下自己复原；
 * 整行可拖：拖到左边的文件夹身上是移动（面板内部的拖动，带本页自己的标记类型，不带系统文件）。
 */
export interface RowActions {
  /** 点名字：文件夹进到它，文本文件打开看，其余文件下载。 */
  onOpen: (entry: DocEntry) => void;
  onRename: (entry: DocEntry, name: string) => Promise<Explanation | null>;
  onMove: (entry: DocEntry) => void;
  onCopy: (entry: DocEntry) => void;
  onDelete: (entry: DocEntry) => Promise<void>;
  /** 删除的第一下、复原：页面据此常显后果那一句，Esc 也先撤它。各行的确认态各管各的。 */
  onArm: (entry: DocEntry) => void;
  onDisarm: (entry: DocEntry) => void;
  /** 正在处理动作的那一条。 */
  busyPath: string | null;
  failures: Readonly<Record<string, Explanation>>;
  /** 等着第二下的那几行（按路径）：每一行常显自己那一句后果。 */
  armedPaths: ReadonlySet<string>;
  /** 撤确认用的重挂记号：变了就把两击确认钮重挂成平时样子。 */
  armToken: number;
  downloadHref: (path: string) => string;
}

/** 删除的第一下之后常显的那句后果（裁决 5）：文件带字节数，文件夹说连同里面的全部内容、不带件数和字节数。 */
export function deleteConsequence(entry: DocEntry): string {
  return entry.kind === "directory"
    ? "删除这个文件夹和里面的全部内容，不能恢复。"
    : `删除这个文件（${formatSize(entry.size)}），不能恢复。`;
}

export function EntryRow({ entry, actions }: { entry: DocEntry; actions: RowActions }) {
  const [editing, setEditing] = useState(false);
  const armed = actions.armedPaths.has(entry.path);
  const busy = actions.busyPath === entry.path;
  const failure = actions.failures[entry.path] ?? null;
  const Icon = entry.kind === "directory" ? Folder : File;

  const onDragStart = (event: DragEvent<HTMLLIElement>): void => {
    event.dataTransfer.setData(DOC_ENTRY_DRAG_TYPE, entry.path);
    event.dataTransfer.effectAllowed = "move";
  };

  // 成了就自己收起输入框：目录视图里行的路径变了会重挂，搜索结果那一视图里行还挂在旧路径上，不收就一直开着
  // （2026-12-04 独立审查 D-01）。
  const rename = async (name: string): Promise<Explanation | null> => {
    const failure = await actions.onRename(entry, name);
    if (failure === null) setEditing(false);
    return failure;
  };

  // 改名时整行换成输入框：InlineNameInput 自己就是那个 <li>，这里不再包一层（包了是 <li> 套 <li>，浏览器会报）。
  if (editing) {
    return (
      <InlineNameInput
        label={`把 ${entry.name} 改成`}
        initial={entry.name}
        placeholder={entry.name}
        submitLabel="改名"
        onSubmit={rename}
        onCancel={() => setEditing(false)}
      />
    );
  }

  return (
    <li
      draggable
      onDragStart={onDragStart}
      className="rounded-control px-2 py-1.5 transition-colors duration-150 hover:bg-fill"
    >
      <div // 名字那一列至少八个字宽：动作按钮再多也不把它挤成省略号（2026-12-03 宽窗口截图实弹）。
        className="grid grid-cols-1 items-center gap-y-1 md:grid-cols-[minmax(8rem,1fr)_4rem_auto_auto] md:gap-x-3"
      >
        <div className="flex min-w-0 items-center gap-2">
          <Icon className="size-4 shrink-0 text-ink-3" aria-hidden="true" />
          {entry.kind === "file" && !isTextDoc(entry.mimeType) ? (
            <a
              href={actions.downloadHref(entry.path)}
              className="truncate text-foreground hover:underline"
              title={entry.name}
            >
              {entry.name}
            </a>
          ) : (
            <button
              type="button"
              className="truncate text-foreground hover:underline"
              title={entry.name}
              onClick={() => actions.onOpen(entry)}
            >
              {entry.name}
            </button>
          )}
        </div>
        <span className="hidden text-right tabular-nums whitespace-nowrap text-ink-3 md:block">
          {entry.kind === "file" ? formatSize(entry.size) : ""}
        </span>
        <time
          dateTime={entry.modifiedAt}
          title={entry.modifiedAt}
          className="hidden whitespace-nowrap tabular-nums text-ink-3 md:block"
        >
          {formatLocalTime(entry.modifiedAt)}
        </time>
        <div className="flex flex-wrap items-center gap-0.5 md:justify-end">
          <button
            type="button"
            className={buttonClass({ variant: "ghost", size: "sm" })}
            aria-label={`改名 ${entry.name}`}
            disabled={busy}
            onClick={() => setEditing(true)}
          >
            改名
          </button>
          <button
            type="button"
            className={buttonClass({ variant: "ghost", size: "sm" })}
            aria-label={`复制 ${entry.name}`}
            disabled={busy}
            onClick={() => actions.onCopy(entry)}
          >
            复制
          </button>
          <button
            type="button"
            className={buttonClass({ variant: "ghost", size: "sm" })}
            aria-label={`移动 ${entry.name}`}
            disabled={busy}
            onClick={() => actions.onMove(entry)}
          >
            移动
          </button>
          {entry.kind === "file" ? (
            <>
              <a
                href={actions.downloadHref(entry.path)}
                className={buttonClass({ variant: "ghost", size: "sm" })}
                aria-label={`下载 ${entry.name}`}
              >
                下载
              </a>
              {isTextDoc(entry.mimeType) ? (
                <button
                  type="button"
                  className={buttonClass({ variant: "ghost", size: "sm" })}
                  aria-label={`编辑 ${entry.name}`}
                  onClick={() => actions.onOpen(entry)}
                >
                  编辑
                </button>
              ) : null}
            </>
          ) : null}
          <ConfirmButton
            key={actions.armToken}
            variant="ghost"
            size="sm"
            confirmLabel="再点一次删除"
            confirmTitle={deleteConsequence(entry)}
            onConfirm={() => void actions.onDelete(entry)}
            onArm={() => actions.onArm(entry)}
            onReset={() => actions.onDisarm(entry)}
            disabled={busy}
          >
            删除
          </ConfirmButton>
        </div>
      </div>
      {/* 窄窗口：大小和时间折到名字下面（宽窗口里这一行不画）。 */}
      <p className="text-caption text-ink-3 md:hidden">
        {entry.kind === "file" ? `${formatSize(entry.size)} · ` : "文件夹 · "}
        {formatLocalTime(entry.modifiedAt)}
      </p>
      {armed ? (
        <p className="mt-1 text-destructive">{deleteConsequence(entry)}再点一次「删除」才会删。</p>
      ) : null}
      {failure !== null ? (
        <p role="alert" className="mt-1 text-destructive">
          {failure.title}。{failure.detail}
          {failure.requestId !== undefined ? ` 请求号 ${failure.requestId}` : ""}
        </p>
      ) : null}
    </li>
  );
}
