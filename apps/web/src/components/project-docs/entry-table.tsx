import { Button, Notice, TextInput } from "@nexus/ui-kit";
import { ChevronRight, FilePlus, FolderPlus, X } from "lucide-react";
import type { FormEvent } from "react";
import { explainFailure, type Explanation } from "../../lib/failure.ts";
import {
  DOC_ENTRY_LIMIT,
  DOC_ROOT_LABEL,
  DOC_SEARCH_LIMIT,
  docPathAncestors,
  nameOf,
} from "../../lib/project-docs.ts";
import type { ProjectDocsModel } from "../../lib/use-project-docs.ts";
import { EntryRow, type RowActions } from "./entry-row.tsx";
import { InlineNameInput } from "./inline-name-input.tsx";

/**
 * 条目区（设计 10「条目区」「搜索框」「新建」「空态」，规格 PD-25、PD-36、PD-38、PD-53 到 PD-55，2026-12-03 T-0092）：
 * 路径面包屑（每一级点得回去）、搜索框、新建文件夹和新建文件、当前目录的直接子项（文件夹在前，服务器已排好）。
 * 有词时换成搜索结果清单；truncated 真时顶上说一句只显示前多少项。失败常显。空态如实说。
 */
export type Creating = "none" | "directory" | "file";

export function EntryTable({
  docs,
  actions,
  creating,
  onStartCreate,
  onCancelCreate,
  onCreate,
}: {
  docs: ProjectDocsModel;
  actions: RowActions;
  creating: Creating;
  onStartCreate: (kind: Exclude<Creating, "none">) => void;
  onCancelCreate: () => void;
  /** 回 null 是成了；回一句是失败（409 挨着输入框说「已经有同名的了」）。 */
  onCreate: (kind: Exclude<Creating, "none">, name: string) => Promise<Explanation | null>;
}) {
  const { search } = docs;
  const onSubmitSearch = (event: FormEvent<HTMLFormElement>): void => event.preventDefault();
  // 搜索时点「新建」：先退出搜索，回到目录视图才出输入框——新建的位置是当前目录，搜索结果里没有「顶上那一行」
  // （2026-12-04 独立审查 D-01：以前点了什么都不出现）。
  const startCreate = (kind: Exclude<Creating, "none">): void => {
    search.setQuery("");
    onStartCreate(kind);
  };
  return (
    <section aria-label="条目区" className="min-w-0 space-y-3">
      <Breadcrumb docs={docs} />
      <div className="flex flex-wrap items-start gap-2">
        <form onSubmit={onSubmitSearch} className="min-w-48 flex-1">
          <TextInput
            label={<span className="sr-only">按文件名搜索</span>}
            placeholder="按文件名搜索"
            value={search.query}
            autoComplete="off"
            onChange={(event) => search.setQuery(event.target.value)}
            onKeyDown={(event) => {
              // Esc 清搜索：不往外传，页面把 Esc 当「回工程详情」。
              if (event.key === "Escape" && search.query !== "") {
                event.stopPropagation();
                search.setQuery("");
              }
            }}
          />
        </form>
        {search.query !== "" ? (
          <Button variant="ghost" size="sm" className="mt-0.5" onClick={() => search.setQuery("")}>
            <X />
            清除搜索
          </Button>
        ) : null}
        <Button
          variant="secondary"
          size="sm"
          className="mt-0.5"
          onClick={() => startCreate("directory")}
        >
          <FolderPlus />
          新建文件夹
        </Button>
        <Button
          variant="secondary"
          size="sm"
          className="mt-0.5"
          onClick={() => startCreate("file")}
        >
          <FilePlus />
          新建文件
        </Button>
      </div>
      <EntryList
        docs={docs}
        actions={actions}
        creating={creating}
        onCancelCreate={onCancelCreate}
        onCreate={onCreate}
      />
    </section>
  );
}

function Breadcrumb({ docs }: { docs: ProjectDocsModel }) {
  const ancestors = docPathAncestors(docs.currentPath);
  return (
    <nav aria-label="路径" className="flex flex-wrap items-center gap-1 text-ui">
      <Crumb
        label={DOC_ROOT_LABEL}
        current={docs.currentPath === ""}
        onClick={() => docs.navigate("")}
      />
      {ancestors.map((path) => (
        <span key={path} className="flex items-center gap-1">
          <ChevronRight className="size-4 text-ink-4" aria-hidden="true" />
          <Crumb
            label={nameOf(path)}
            current={path === docs.currentPath}
            onClick={() => docs.navigate(path)}
          />
        </span>
      ))}
    </nav>
  );
}

function Crumb({
  label,
  current,
  onClick,
}: {
  label: string;
  current: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-current={current ? "page" : undefined}
      className={`max-w-64 truncate rounded-control px-1.5 py-0.5 hover:bg-fill ${
        current ? "font-medium text-foreground" : "text-primary"
      }`}
      onClick={onClick}
    >
      {label}
    </button>
  );
}

function EntryList({
  docs,
  actions,
  creating,
  onCancelCreate,
  onCreate,
}: {
  docs: ProjectDocsModel;
  actions: RowActions;
  creating: Creating;
  onCancelCreate: () => void;
  onCreate: (kind: Exclude<Creating, "none">, name: string) => Promise<Explanation | null>;
}) {
  const { search, entries } = docs;
  const creatingRow =
    creating === "none" || search.searching ? null : (
      <InlineNameInput
        label={creating === "directory" ? "新文件夹的名字" : "新文件的名字"}
        placeholder={creating === "directory" ? "新文件夹的名字" : "新文件的名字"}
        submitLabel="新建"
        onSubmit={(name) => onCreate(creating, name)}
        onCancel={onCancelCreate}
      />
    );

  if (search.searching) {
    const result = search.result;
    if (result === undefined || search.pending)
      return <p className="text-ink-2">正在搜「{search.query.trim()}」……</p>;
    if (!result.ok)
      return (
        <Notice
          tone="error"
          title="搜索失败"
          requestId={explainFailure(result.failure, result.details).requestId}
        >
          {explainFailure(result.failure, result.details).detail}
        </Notice>
      );
    return (
      <>
        <p className="text-ink-2">
          名字带「{search.query.trim()}」的文件和文件夹
          {result.data.truncated ? `（只显示前 ${DOC_SEARCH_LIMIT} 条）` : ""}
        </p>
        {result.data.entries.length === 0 ? (
          <p className="text-ink-2">没有名字带「{search.query.trim()}」的文件或文件夹。</p>
        ) : (
          <ul className="space-y-0.5" aria-label="搜索结果">
            {result.data.entries.map((entry) => (
              <EntryRow key={entry.path} entry={entry} actions={actions} />
            ))}
          </ul>
        )}
      </>
    );
  }

  if (entries === undefined) return <p className="text-ink-2">正在取……</p>;
  if (!entries.ok) {
    if (docs.currentGone)
      return (
        <div className="space-y-2 text-ink-2">
          <p>这个文件夹已经不在了（可能刚被删掉，或者删空之后被一并清掉）。</p>
          <Button variant="secondary" size="sm" onClick={() => docs.navigate("")}>
            回文档根
          </Button>
        </div>
      );
    const said = explainFailure(entries.failure, entries.details);
    return (
      <Notice tone="error" title="取不到这一层的内容" requestId={said.requestId}>
        {said.detail}
      </Notice>
    );
  }
  const list = entries.data;
  const empty =
    docs.currentPath === "" ? (
      <p className="text-ink-2">这个工程还没有文档。把文件或文件夹拖进来。</p>
    ) : (
      <p className="text-ink-2">这个文件夹是空的。</p>
    );
  return (
    <>
      {list.truncated ? (
        <p className="text-ink-2">这一层的东西太多，只显示前 {DOC_ENTRY_LIMIT} 项。</p>
      ) : null}
      {list.entries.length === 0 && creatingRow === null ? empty : null}
      <ul className="space-y-0.5" aria-label="条目">
        {creatingRow}
        {list.entries.map((entry) => (
          <EntryRow key={entry.path} entry={entry} actions={actions} />
        ))}
      </ul>
    </>
  );
}
