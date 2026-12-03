import { Panel, buttonClass } from "@nexus/ui-kit";
import { useRef, useState, type DragEvent, type ReactNode } from "react";

/**
 * 投放区（设计 10「投放区」「从电脑上选」，规格 PD-50、PD-51，2026-12-03 T-0092）：整个面板都是。
 * 面板的根元素挂拖放的四个事件。进来、悬停、松开只看一样：拖来的数据里有没有系统文件（dataTransfer.types 含 Files）——
 * 有就收集上传，不用再点「开始」；没有而带本页自己的标记类型，是面板内部的拖动（条目拖进左边的文件夹＝移动），交给树处理。
 * 「从电脑上选」是两个隐藏的文件输入框（选文件的、选文件夹的），和拖放走同一个收集函数（裁决 6）。
 */

/** 面板内部拖动一个条目时写进 dataTransfer 的标记类型；数据是它的相对路径。 */
export const DOC_ENTRY_DRAG_TYPE = "application/x-nexus-docs-entry";

const typesOf = (dataTransfer: DataTransfer): string[] => Array.from(dataTransfer.types);
export const hasFiles = (dataTransfer: DataTransfer): boolean =>
  typesOf(dataTransfer).includes("Files");
export const hasEntry = (dataTransfer: DataTransfer): boolean =>
  typesOf(dataTransfer).includes(DOC_ENTRY_DRAG_TYPE);

export function DropPanel({
  currentDir,
  onFiles,
  children,
}: {
  /** 当前打开的目录：拖到面板（不是某个文件夹身上）的文件落在它里面（裁决 9）。 */
  currentDir: string;
  onFiles: (files: File[], dir: string) => void;
  children: ReactNode;
}) {
  const filesInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  // 拖进来和离开在子元素上也会各触发一次：用计数器认「还在面板里」，单看一次离开会闪。
  const [depth, setDepth] = useState(0);
  const dragging = depth > 0;

  const onDragEnter = (event: DragEvent<HTMLElement>): void => {
    if (hasFiles(event.dataTransfer)) {
      event.preventDefault();
      setDepth((count) => count + 1);
    } else if (hasEntry(event.dataTransfer)) event.preventDefault();
  };
  const onDragOver = (event: DragEvent<HTMLElement>): void => {
    // 要 preventDefault 浏览器才允许在这里松开。
    if (hasFiles(event.dataTransfer)) {
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    } else if (hasEntry(event.dataTransfer)) {
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
    }
  };
  const onDragLeave = (event: DragEvent<HTMLElement>): void => {
    if (hasFiles(event.dataTransfer)) setDepth((count) => Math.max(0, count - 1));
  };
  const onDrop = (event: DragEvent<HTMLElement>): void => {
    setDepth(0);
    if (!hasFiles(event.dataTransfer)) return;
    event.preventDefault();
    onFiles(Array.from(event.dataTransfer.files), currentDir);
  };

  const picked = (input: HTMLInputElement | null): void => {
    if (input === null) return;
    const files = Array.from(input.files ?? []);
    // 清掉选的值：同一个文件再选一次还会触发 change。
    input.value = "";
    if (files.length > 0) onFiles(files, currentDir);
  };

  return (
    <Panel
      aria-label="工程文档"
      data-dragging={dragging ? "true" : undefined}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      className={dragging ? "ring-2 ring-ring/50" : undefined}
    >
      <p className="border-b border-dashed border-border-strong pb-3 text-ink-2">
        {dragging ? "松手就开始上传，落在" : "把文件或文件夹拖到这里，落在"}
        <span className="text-foreground">{currentDir === "" ? "文档根" : currentDir}</span>
        {dragging ? (
          "。"
        ) : (
          <>
            ；或者从电脑上
            <button
              type="button"
              className={buttonClass({ variant: "link", size: "sm" })}
              onClick={() => filesInput.current?.click()}
            >
              选文件
            </button>
            或
            <button
              type="button"
              className={buttonClass({ variant: "link", size: "sm" })}
              onClick={() => folderInput.current?.click()}
            >
              选文件夹
            </button>
            。
          </>
        )}
      </p>
      {/* 两个隐藏的文件输入框：选文件的、选文件夹的（带 webkitdirectory）。React 的类型里没有这个属性，按字符串铺进去，浏览器认它。 */}
      <input
        ref={filesInput}
        type="file"
        multiple
        hidden
        aria-label="从电脑上选文件"
        onChange={(event) => picked(event.currentTarget)}
      />
      <input
        ref={folderInput}
        type="file"
        {...{ webkitdirectory: "" }}
        hidden
        aria-label="从电脑上选文件夹"
        onChange={(event) => picked(event.currentTarget)}
      />
      {children}
    </Panel>
  );
}
