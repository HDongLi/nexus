import { Button } from "@nexus/ui-kit";
import { ChevronDown, ChevronRight, Folder } from "lucide-react";
import { useEffect, useState, type DragEvent } from "react";
import { api } from "../../lib/api.ts";
import { explainFailure } from "../../lib/failure.ts";
import { DOC_ROOT_LABEL, docPathAncestors, docsKeys } from "../../lib/project-docs.ts";
import { useEndpoint } from "../../lib/use-endpoint.ts";
import { DOC_ENTRY_DRAG_TYPE, hasEntry, hasFiles } from "./drop-panel.tsx";

/**
 * 左边的树（设计 10「树」，规格 PD-26、PD-54，2026-12-03 T-0092）：只有文件夹。
 * 进页面读根一层；展开一个文件夹才读它的子文件夹（一次独立的读，不靠缓存里的祖先）。点文件夹的名字进到它。
 * 两样落点：把条目拖到文件夹身上是移动（面板内部的拖动）；把系统文件拖到它身上就落在它里面（裁决 9）。
 * 窄窗口下由父组件收进开关，这里不管宽度。
 */
export function FolderTree({
  projectId,
  currentPath,
  onOpen,
  onMoveTo,
  onFiles,
}: {
  projectId: string;
  /** 当前在哪一层：它和它的祖先展开着、它高亮。 */
  currentPath: string;
  /** 点文件夹的名字。页面上进到它；选目标的对话框里是选中它。 */
  onOpen: (path: string) => void;
  onMoveTo: (entryPath: string, folder: string) => void;
  onFiles: (files: File[], dir: string) => void;
}) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  // 进到哪一层，它和它的祖先都展开着：人看得出自己在哪。
  useEffect(() => {
    setExpanded((prev) => {
      const next = new Set(prev);
      for (const path of [...docPathAncestors(currentPath), currentPath]) next.add(path);
      return next.size === prev.size ? prev : next;
    });
  }, [currentPath]);
  const toggle = (path: string): void =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });

  return (
    <nav aria-label="文件夹的树">
      <ul className="space-y-0.5">
        <TreeNode
          projectId={projectId}
          currentPath={currentPath}
          onOpen={onOpen}
          path=""
          hasChildren
          expanded={expanded}
          onToggle={toggle}
          onMoveTo={onMoveTo}
          onFiles={onFiles}
        />
      </ul>
    </nav>
  );
}

function TreeNode({
  projectId,
  currentPath,
  onOpen,
  path,
  hasChildren,
  expanded,
  onToggle,
  onMoveTo,
  onFiles,
}: {
  projectId: string;
  currentPath: string;
  onOpen: (path: string) => void;
  path: string;
  /** 上一层报的「里面有子文件夹」（契约的 hasChildren）：决定画不画展开钮。文档根恒真。 */
  hasChildren: boolean;
  expanded: ReadonlySet<string>;
  onToggle: (path: string) => void;
  onMoveTo: (entryPath: string, folder: string) => void;
  onFiles: (files: File[], dir: string) => void;
}) {
  const open = expanded.has(path);
  // 每一层是一次独立的读（规格 PD-26），展开着才读：进页面只有文档根开着，读根一层；文件夹里有没有子文件夹
  // 看上一层给的 hasChildren，不用为了画展开钮把每个看得见的文件夹都预读一遍（2026-12-03 端到端第 2 步实弹：
  // 预读的那一小会儿，刚建的空文件夹也带着展开钮）。
  const folders = useEndpoint(
    docsKeys.tree(projectId, path),
    () =>
      api.GET("/api/v1/projects/{projectId}/docs/tree", {
        params: { path: { projectId }, ...(path === "" ? {} : { query: { path } }) },
      }),
    undefined,
    open || path === "",
  );
  const current = currentPath === path;
  const [over, setOver] = useState(0);
  const name = path === "" ? DOC_ROOT_LABEL : path.slice(path.lastIndexOf("/") + 1);

  const accepts = (dataTransfer: DataTransfer): boolean =>
    hasEntry(dataTransfer) || hasFiles(dataTransfer);
  const onDragEnter = (event: DragEvent<HTMLDivElement>): void => {
    if (!accepts(event.dataTransfer)) return;
    event.preventDefault();
    setOver((count) => count + 1);
  };
  const onDragLeave = (event: DragEvent<HTMLDivElement>): void => {
    if (accepts(event.dataTransfer)) setOver((count) => Math.max(0, count - 1));
  };
  const onDrop = (event: DragEvent<HTMLDivElement>): void => {
    setOver(0);
    const entry = event.dataTransfer.getData(DOC_ENTRY_DRAG_TYPE);
    if (entry !== "") {
      event.preventDefault();
      event.stopPropagation();
      onMoveTo(entry, path);
      return;
    }
    if (hasFiles(event.dataTransfer)) {
      event.preventDefault();
      event.stopPropagation();
      onFiles(Array.from(event.dataTransfer.files), path);
    }
  };

  // 工程目录还没建出来时这一层回 404：按空处理，不是失败（设计 10「落点」）。
  const failed =
    folders.data !== undefined && !folders.data.ok && folders.data.failure.code !== "not_found";
  const children =
    folders.data?.ok === true
      ? folders.data.data.entries
      : folders.data !== undefined && !failed
        ? []
        : undefined;

  return (
    <li>
      <div
        className={`flex items-center gap-1 rounded-control pr-2 ${over > 0 ? "bg-fill-strong" : ""}`}
        onDragEnter={onDragEnter}
        onDragOver={(event) => {
          if (accepts(event.dataTransfer)) event.preventDefault();
        }}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        {hasChildren || open ? (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={open ? `收起 ${name}` : `展开 ${name}`}
            aria-expanded={open}
            onClick={() => onToggle(path)}
          >
            {open ? <ChevronDown /> : <ChevronRight />}
          </Button>
        ) : (
          <span className="size-6 shrink-0" aria-hidden="true" />
        )}
        <Folder className="size-4 shrink-0 text-ink-3" aria-hidden="true" />
        <button
          type="button"
          className={`min-w-0 flex-1 truncate rounded-control px-1.5 py-1 text-left hover:bg-fill ${
            current ? "font-medium text-primary" : ""
          }`}
          aria-current={current ? "true" : undefined}
          onClick={() => onOpen(path)}
        >
          {name}
        </button>
      </div>
      {open ? (
        <ul className="ml-3.5 space-y-0.5 border-l border-border pl-1.5">
          {failed && folders.data !== undefined && !folders.data.ok ? (
            <li className="px-2 py-1 text-destructive">
              取不到这一层的文件夹：
              {explainFailure(folders.data.failure, folders.data.details).detail}
            </li>
          ) : null}
          {children === undefined && folders.isPending ? (
            <li className="px-2 py-1 text-ink-3">正在取……</li>
          ) : null}
          {children?.map((child) => (
            <TreeNode
              key={child.path}
              projectId={projectId}
              currentPath={currentPath}
              onOpen={onOpen}
              path={child.path}
              hasChildren={child.hasChildren}
              expanded={expanded}
              onToggle={onToggle}
              onMoveTo={onMoveTo}
              onFiles={onFiles}
            />
          ))}
        </ul>
      ) : null}
    </li>
  );
}
