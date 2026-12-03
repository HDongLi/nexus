import { Button, Notice, PageBody, PageHeader, Panel, buttonClass } from "@nexus/ui-kit";
import { useQueryClient } from "@tanstack/react-query";
import { Link, createFileRoute, useNavigate } from "@tanstack/react-router";
import { ArrowLeft, FolderTree as FolderTreeIcon } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { DropPanel } from "../../components/project-docs/drop-panel.tsx";
import { EntryTable, type Creating } from "../../components/project-docs/entry-table.tsx";
import type { RowActions } from "../../components/project-docs/entry-row.tsx";
import { FolderTree } from "../../components/project-docs/folder-tree.tsx";
import { LocationBar } from "../../components/project-docs/location-bar.tsx";
import { TargetDialog, type TargetRequest } from "../../components/project-docs/target-dialog.tsx";
import { TextDialog } from "../../components/project-docs/text-dialog.tsx";
import { UploadList } from "../../components/project-docs/upload-list.tsx";
import { api } from "../../lib/api.ts";
import { explainFailure, type Explanation } from "../../lib/failure.ts";
import {
  collectUploads,
  downloadUrl,
  joinDocPath,
  type DocEntry,
  type UploadChoice,
} from "../../lib/project-docs.ts";
import { createUploadQueue, type UploadQueue } from "../../lib/project-docs-upload.ts";
import { apiTransport } from "../../lib/project-docs-upload-transport.ts";
import { displayNameOf, isProjectId, type ProjectDetail } from "../../lib/projects.ts";
import { formatSize } from "../../lib/sessions.ts";
import { useExpireSession } from "../../lib/session.ts";
import { useEndpoint } from "../../lib/use-endpoint.ts";
import { invalidateDocsListing, useProjectDocs } from "../../lib/use-project-docs.ts";

/**
 * 工程下的「文档」页 `/projects/{projectId}/docs`（设计 10「页面」，规格 PD-49 到 PD-56，2026-12-03 T-0092）。
 * 文件名里的下划线是逃出工程详情的嵌套：详情页不开 Outlet，这一页直接挂在外壳下（同队列页）。
 * 这个文件只做门和布局：进页面先问一句工程详情，看不见的工程是 404 那张卡；取数与改动在 use-project-docs.ts，
 * 各块在 components/project-docs/。抬头「回工程详情」是这一页的关闭钮；页内没有对话框开着时按 Esc 也回工程详情。
 */
export const Route = createFileRoute("/projects/$projectId_/docs")({
  head: () => ({ meta: [{ title: "工程文档 · nexus" }] }),
  component: ProjectDocsRoute,
});

function LoadingPage() {
  return (
    <>
      <PageHeader title="工程文档" />
      <PageBody>
        <Panel>
          <p className="text-ink-2">正在取工程……</p>
        </Panel>
      </PageBody>
    </>
  );
}

/** 编号不存在、或者看不见（规格 PD-03：看不见和不存在回同一个 404）：同一张卡，一条走得通的路。 */
function MissingProject() {
  return (
    <>
      <PageHeader title="工程文档" />
      <PageBody>
        <Panel>
          <p className="text-ink-2">这个工程不存在，或者你看不到它。</p>
          <div className="mt-4">
            <Link to="/projects" className={buttonClass()}>
              回工程清单
            </Link>
          </div>
        </Panel>
      </PageBody>
    </>
  );
}

function ProjectDocsRoute() {
  const { projectId } = Route.useParams();
  // 标题要带工程名，顺带就是进门的那一问：看不见的工程这里先回 404。
  const detail = useEndpoint(["projects", "detail", projectId], () =>
    api.GET("/api/v1/projects/{projectId}", { params: { path: { projectId } } }),
  );
  if (!isProjectId(projectId)) return <MissingProject />;
  if (detail.data !== undefined && !detail.data.ok && detail.data.failure.code === "not_found")
    return <MissingProject />;
  if (detail.data === undefined) return <LoadingPage />;
  if (!detail.data.ok) {
    const said = explainFailure(detail.data.failure, detail.data.details);
    return (
      <>
        <PageHeader title="工程文档" />
        <PageBody>
          <Panel>
            <Notice tone="error" title={said.title} requestId={said.requestId}>
              {said.detail}
            </Notice>
          </Panel>
        </PageBody>
      </>
    );
  }
  return <ProjectDocsPage projectId={projectId} project={detail.data.data.project} />;
}

function ProjectDocsPage({ projectId, project }: { projectId: string; project: ProjectDetail }) {
  const docs = useProjectDocs(projectId);
  const queryClient = useQueryClient();
  const expire = useExpireSession();
  const navigate = useNavigate();
  const [creating, setCreating] = useState<Creating>("none");
  const [treeOpen, setTreeOpen] = useState(false);
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [failures, setFailures] = useState<Readonly<Record<string, Explanation>>>({});
  // 等着第二下的删除按路径各记各的（2026-12-04 独立审查 D-06）：只记一个的话，第二行进入确认态时
  // 第一行的后果句就没了，字样却还写着「再点一次删除」。
  const [armedPaths, setArmedPaths] = useState<ReadonlySet<string>>(() => new Set());
  const [armToken, setArmToken] = useState(0);
  const [deleteNote, setDeleteNote] = useState<string | null>(null);
  const [textEntry, setTextEntry] = useState<DocEntry | null>(null);
  const [target, setTarget] = useState<TargetRequest | null>(null);
  const dialogOpen = textEntry !== null || target !== null;

  // 上传队列一个页面一份（2026-12-03 T-0092）：收场和第一片落定都作废条目区和树（规格 PD-23、PD-55）。页面走了就停。
  const [queue] = useState<UploadQueue>(() =>
    createUploadQueue({
      transport: apiTransport(projectId),
      onSettled: () => invalidateDocsListing(queryClient, projectId),
      onFirstChunk: () => invalidateDocsListing(queryClient, projectId),
      onSessionExpired: () => expire(),
    }),
  );
  const items = useSyncExternalStore(queue.subscribe, () => queue.items);
  // 页面走了队列就停。不直接写在清理里：开发模式开着 StrictMode，effect 会挂上、卸掉、再挂一次，
  // 卸掉那一趟就把队列停了的话，之后拖进来的文件一个都不会传（2026-12-03 T-0092 读码所见）。所以先推后一拍，重新挂上就取消它。
  const stopTimer = useRef<number | undefined>(undefined);
  useEffect(() => {
    window.clearTimeout(stopTimer.current);
    return () => {
      stopTimer.current = window.setTimeout(() => queue.stop(), 0);
    };
  }, [queue]);

  // Esc 归页面：页内没有对话框开着、没有等着第二下的删除时，回工程详情（规格 PD-49）。
  // 行内的输入框和对话框自己接住 Esc（React 的 stopPropagation 到不了 window），所以这里只管剩下的场合。
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || dialogOpen) return;
      if (armedPaths.size > 0) {
        setArmedPaths(new Set());
        setArmToken((token) => token + 1);
        return;
      }
      void navigate({ to: "/projects/$projectId", params: { projectId }, replace: true });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [armedPaths, dialogOpen, navigate, projectId]);

  const setFailure = (path: string, failure: Explanation | null): void =>
    setFailures((current) => {
      const next = { ...current };
      if (failure === null) delete next[path];
      else next[path] = failure;
      return next;
    });

  const onFiles = (files: File[], dir: string): void => queue.add(collectUploads(files, dir));
  const onOpen = (entry: DocEntry): void => {
    if (entry.kind === "directory") docs.navigate(entry.path);
    else setTextEntry(entry);
  };
  const onRename = async (entry: DocEntry, name: string): Promise<Explanation | null> => {
    if (name === "" || name === entry.name) return null;
    const result = await docs.rename(entry.path, name);
    return result.ok ? null : result.failure;
  };
  const disarm = (path: string): void =>
    setArmedPaths((current) => {
      if (!current.has(path)) return current;
      const next = new Set(current);
      next.delete(path);
      return next;
    });
  const onDelete = async (entry: DocEntry): Promise<void> => {
    setBusyPath(entry.path);
    disarm(entry.path);
    setDeleteNote(null);
    const result = await docs.remove(entry);
    setBusyPath(null);
    if (result.ok) {
      // 删完用回应里的两个数说一句结果（裁决 5）。
      setDeleteNote(
        result.data.removed === "directory"
          ? `已删除文件夹：${result.data.files} 个文件，${formatSize(result.data.bytes)}`
          : `已删除文件：${formatSize(result.data.bytes)}`,
      );
      setFailure(entry.path, null);
    } else setFailure(entry.path, result.failure);
  };
  /** 拖到左边的文件夹身上是移动（规格 PD-50）：条目的种类从当前清单或搜索结果里认。 */
  const onMoveTo = async (entryPath: string, folder: string): Promise<void> => {
    const entry = findEntry(docs.entries, entryPath) ?? findEntry(docs.search.result, entryPath);
    if (entry === undefined) return;
    setBusyPath(entryPath);
    const result = await docs.move(entryPath, folder, entry.kind);
    setBusyPath(null);
    setFailure(entryPath, result.ok ? null : result.failure);
  };
  const onCreate = async (
    kind: Exclude<Creating, "none">,
    name: string,
  ): Promise<Explanation | null> => {
    if (name === "") return { title: "先写一个名字", detail: "名字不能是空的。" };
    const path = joinDocPath(docs.currentPath, name);
    const result =
      kind === "directory" ? await docs.createDirectory(path) : await docs.createFile(path);
    if (result.ok) setCreating("none");
    return result.ok ? null : result.failure;
  };

  const actions: RowActions = {
    onOpen,
    onRename,
    onMove: (entry) => setTarget({ entry, mode: "move" }),
    onCopy: (entry) => setTarget({ entry, mode: "copy" }),
    onDelete,
    onArm: (entry) => setArmedPaths((current) => new Set(current).add(entry.path)),
    onDisarm: (entry) => disarm(entry.path),
    busyPath,
    failures,
    armedPaths,
    armToken,
    downloadHref: (path) => downloadUrl(projectId, path),
  };

  return (
    <>
      <PageHeader
        title={`${displayNameOf(project)} · 文档`}
        actions={
          <Link
            to="/projects/$projectId"
            params={{ projectId }}
            className={buttonClass({ variant: "secondary", size: "sm" })}
          >
            <ArrowLeft />
            回工程详情
          </Link>
        }
      />
      <PageBody wide>
        <LocationBar docs={docs} />
        <DropPanel currentDir={docs.currentPath} onFiles={onFiles}>
          <div className="space-y-4">
            {items.length > 0 ? (
              <UploadList
                items={items}
                onChoose={(id, choice: UploadChoice) => void queue.choose(id, choice)}
                onChooseAll={(choice: UploadChoice) => void queue.chooseAll(choice)}
              />
            ) : null}
            {deleteNote !== null ? (
              <Notice tone="success" title={deleteNote}>
                <button
                  type="button"
                  className={buttonClass({ variant: "ghost", size: "sm" })}
                  onClick={() => setDeleteNote(null)}
                >
                  知道了
                </button>
              </Notice>
            ) : null}
            {/* 窄窗口（768 以下）树收进开关、排在条目区上面；宽窗口固定在左边。同一份标记，只靠断点类切换。 */}
            <Button
              variant="secondary"
              size="sm"
              className="md:hidden"
              aria-expanded={treeOpen}
              onClick={() => setTreeOpen((open) => !open)}
            >
              <FolderTreeIcon />
              文件夹
            </Button>
            <div className="flex flex-col gap-4 md:flex-row">
              <div className={`${treeOpen ? "block" : "hidden"} shrink-0 md:block md:w-56`}>
                <FolderTree
                  projectId={projectId}
                  currentPath={docs.currentPath}
                  onOpen={docs.navigate}
                  onMoveTo={onMoveTo}
                  onFiles={onFiles}
                />
              </div>
              <EntryTable
                docs={docs}
                actions={actions}
                creating={creating}
                onStartCreate={(kind) => setCreating(kind)}
                onCancelCreate={() => setCreating("none")}
                onCreate={onCreate}
              />
            </div>
          </div>
        </DropPanel>
      </PageBody>
      {textEntry !== null ? (
        <TextDialog
          key={textEntry.path}
          readText={docs.readText}
          writeText={docs.writeText}
          entry={textEntry}
          onClose={() => setTextEntry(null)}
        />
      ) : null}
      {target !== null ? (
        <TargetDialog docs={docs} request={target} onClose={() => setTarget(null)} />
      ) : null}
    </>
  );
}

/** 一份清单（取到了的）里按路径找条目。 */
function findEntry<T extends { entries: readonly DocEntry[] }>(
  list: { ok: true; data: T } | { ok: false } | undefined,
  path: string,
): DocEntry | undefined {
  return list !== undefined && list.ok
    ? list.data.entries.find((entry) => entry.path === path)
    : undefined;
}
