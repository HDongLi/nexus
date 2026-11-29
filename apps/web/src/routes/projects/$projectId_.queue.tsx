import { Notice, PageBody, PageHeader, Panel, buttonClass } from "@nexus/ui-kit";
import { useQueryClient } from "@tanstack/react-query";
import { Link, createFileRoute } from "@tanstack/react-router";
import { Inbox, ListTodo, MessagesSquare, Plus } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { EnqueueForm } from "../../components/queue/enqueue-form.tsx";
import { TaskList } from "../../components/queue/task-rows.tsx";
import { api, callApi, type Outcome } from "../../lib/api.ts";
import { explainFailure, type Explanation } from "../../lib/failure.ts";
import { displayNameOf, type ProjectDetail } from "../../lib/projects.ts";
import {
  fetchReceiptPage,
  hasRuling,
  queueGate,
  receiptRefetch,
  rulingStateOf,
  splitTasks,
  upsertTask,
  type EnqueueResult,
  type QueueTask,
  type QueueTaskList,
  type RulingState,
  type TaskAction,
} from "../../lib/queue.ts";
import { redactedCount } from "../../lib/sessions.ts";
import { useExpireSession } from "../../lib/session.ts";
import { useEndpoint, useOutcomes } from "../../lib/use-endpoint.ts";

/**
 * 队列页 `/projects/{projectId}/queue`（设计 05「页面」，规格 Q-56 到 Q-59，2026-11-29）。
 * 文件名里的下划线是逃出工程详情的嵌套：详情页不开 Outlet，这一页直接挂在外壳下。
 * 三块从上到下：在途的任务、入队框、最近收场的。看不见工程的人打开是 404（同工程详情的口径）。
 */
export const Route = createFileRoute("/projects/$projectId_/queue")({
  head: () => ({ meta: [{ title: "任务队列 · nexus" }] }),
  component: QueuePageRoute,
});

/** 轮询间隔 5 秒：任务的状态变了 5 秒内页面要跟着变（规格 Q-59）。任务清单总在轮询，沙盒清单有带沙盒的在途任务时才轮询。 */
const POLL_MS = 5000;

/** 人合了它的沙盒之后，队列要到下一拍才把任务收尾成完成（规格 Q-24）：先说一句处境。 */
const MERGED_NOTE = "已合入默认分支。队列会在下一拍把这个任务收尾为完成。";

const tasksKey = (projectId: string): string[] => ["queue", "tasks", projectId];
const sandboxesKey = (projectId: string): string[] => ["sandboxes", "list", projectId];
/** 一条等人任务的那份回执的缓存键：按工程和序号。一份回执不会变，同一个键取到一次就留着。 */
const receiptKey = (projectId: string, seq: number): string[] => [
  "receipts",
  "one",
  projectId,
  String(seq),
];

/** 编号不存在、或者看不见（规格 Q-05：看不见和不存在回同一个 404）：同一张卡，一条走得通的路。 */
function MissingProject() {
  return (
    <>
      <PageHeader title="任务队列" />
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

function QueuePageRoute() {
  const { projectId } = Route.useParams();
  // 标题要带工程名，顺带就是进门的那一问：看不见的工程这里先回 404。
  const detail = useEndpoint(["projects", "detail", projectId], () =>
    api.GET("/api/v1/projects/{projectId}", { params: { path: { projectId } } }),
  );
  const gate = queueGate(projectId, detail.data);
  if (gate.kind === "missing") return <MissingProject />;
  if (gate.kind === "pending") {
    return (
      <>
        <PageHeader title="任务队列" />
        <PageBody>
          <Panel>
            <p className="text-ink-2">正在取工程……</p>
          </Panel>
        </PageBody>
      </>
    );
  }
  if (gate.kind === "failed") {
    return (
      <>
        <PageHeader title="任务队列" />
        <PageBody>
          <Panel>
            <Notice
              tone="error"
              title={gate.explanation.title}
              requestId={gate.explanation.requestId}
            >
              {gate.explanation.detail}
            </Notice>
          </Panel>
        </PageBody>
      </>
    );
  }
  return <QueuePage projectId={projectId} project={gate.project} />;
}

/** 一处取数的失败给人看的样子；取到了、或还没取回 null。 */
function failureOf<T>(outcome: Outcome<T> | undefined): Explanation | null {
  return outcome !== undefined && !outcome.ok
    ? explainFailure(outcome.failure, outcome.details)
    : null;
}

function QueuePage({ projectId, project }: { projectId: string; project: ProjectDetail }) {
  const expire = useExpireSession();
  const queryClient = useQueryClient();
  const tasks = useEndpoint(
    tasksKey(projectId),
    () =>
      api.GET("/api/v1/projects/{projectId}/queue/tasks", {
        params: { path: { projectId } },
      }),
    POLL_MS,
  );
  const split = tasks.data?.ok === true ? splitTasks(tasks.data.data.tasks) : undefined;
  // 有带沙盒的在途任务时才取沙盒清单（设计 05「页面」）：没有要对着看的沙盒就不问。
  const needExtras = split?.open.some((task) => task.sandboxId !== "") ?? false;
  const sandboxes = useEndpoint(
    sandboxesKey(projectId),
    () =>
      api.GET("/api/v1/projects/{projectId}/sandboxes", {
        params: { path: { projectId } },
      }),
    POLL_MS,
    needExtras,
  );
  // 等人且带着回执序号的在途任务，各按序号取那一份回执（2026-11-30 T-0043，审查 D-03、D-04）：列哪一份由后端定，
  // 页面不再翻整个工程的回执清单去猜。取到一次就留着（一份回执不会变）；没取到照 5 秒一轮再试，失败在那一行里常显。
  const rulingTasks = split?.open.filter(hasRuling) ?? [];
  const receiptQueries = useOutcomes(
    rulingTasks.map((task) => ({
      key: receiptKey(projectId, task.waitingReceiptSeq),
      fetch: () => fetchReceiptPage(projectId, task.waitingReceiptSeq - 1),
      refetch: receiptRefetch,
    })),
  );
  const rulings: Record<string, RulingState> = {};
  rulingTasks.forEach((task, index) => {
    rulings[task.id] = rulingStateOf(receiptQueries[index]?.data, task.waitingReceiptSeq);
  });

  const [pendingId, setPendingId] = useState<string | null>(null);
  const [rowFailures, setRowFailures] = useState<Record<string, Explanation>>({});
  const [redactions, setRedactions] = useState<Record<string, number>>({});
  const [notes, setNotes] = useState<Record<string, string>>({});

  // 停取过一阵再开取：缓存里可能是不再新鲜的一页（全局的新鲜期比一轮轮询长），先作废重取。
  // 进页面那一次不算：那时清单本来就要取，再作废只是白多发请求。
  const wasNeeded = useRef(needExtras);
  useEffect(() => {
    const reopened = needExtras && !wasNeeded.current;
    wasNeeded.current = needExtras;
    if (!reopened) return;
    void queryClient.invalidateQueries({ queryKey: sandboxesKey(projectId) });
  }, [needExtras, projectId, queryClient]);

  /** 动作带回的那条任务写回清单：已有的原位换掉，页面不排次序（真实次序靠紧跟着的重取）。 */
  const writeTask = useCallback(
    (task: QueueTask): void => {
      queryClient.setQueryData<Outcome<QueueTaskList>>(tasksKey(projectId), (old) =>
        old === undefined || !old.ok
          ? { ok: true, data: { tasks: [task] } }
          : { ok: true, data: { tasks: upsertTask(old.data.tasks, task) } },
      );
      void queryClient.invalidateQueries({ queryKey: tasksKey(projectId) });
    },
    [projectId, queryClient],
  );

  const onEnqueued = useCallback(
    (result: EnqueueResult): void => {
      // 规格 Q-59：入队成功把带回的那条直接画出来，不等下一次刷新（判重命中带回已有的那条，一样）。
      writeTask(result.task);
      const hits = result.inspection?.hits;
      if (hits !== undefined && hits.length > 0)
        setRedactions((current) => ({ ...current, [result.task.id]: redactedCount(hits) }));
    },
    [writeTask],
  );

  const failRow = useCallback((taskId: string, explanation: Explanation | null): void => {
    setRowFailures((current) => {
      const next = { ...current };
      if (explanation === null) delete next[taskId];
      else next[taskId] = explanation;
      return next;
    });
  }, []);

  const runAction = useCallback(
    async (task: QueueTask, action: TaskAction): Promise<void> => {
      if (action === "merge") {
        // 合入走会话模块的合入路由（规格 Q-57），不是队列的动作。
        if (task.sandboxId === "") return;
        setPendingId(task.id);
        const merged = await callApi(() =>
          api.POST("/api/v1/projects/{projectId}/sandboxes/{sandboxId}/merge", {
            params: { path: { projectId, sandboxId: task.sandboxId } },
          }),
        );
        setPendingId(null);
        // 成败都刷一遍沙盒清单：撞冲突会改变沙盒的状态（会话模块已派了解冲突的指令），页面要跟上。
        void queryClient.invalidateQueries({ queryKey: sandboxesKey(projectId) });
        if (!merged.ok) {
          if (merged.failure.code === "auth_required") {
            expire();
            return;
          }
          failRow(task.id, explainFailure(merged.failure, merged.details));
          return;
        }
        failRow(task.id, null);
        setNotes((current) => ({ ...current, [task.id]: MERGED_NOTE }));
        void queryClient.invalidateQueries({ queryKey: tasksKey(projectId) });
        return;
      }
      setPendingId(task.id);
      failRow(task.id, null);
      const path =
        action === "cancel"
          ? "/api/v1/projects/{projectId}/queue/tasks/{taskId}/cancel"
          : action === "pin"
            ? "/api/v1/projects/{projectId}/queue/tasks/{taskId}/pin"
            : action === "resume"
              ? "/api/v1/projects/{projectId}/queue/tasks/{taskId}/resume"
              : "/api/v1/projects/{projectId}/queue/tasks/{taskId}/retry";
      const result = await callApi(() =>
        api.POST(path, { params: { path: { projectId, taskId: task.id } } }),
      );
      setPendingId(null);
      if (!result.ok) {
        if (result.failure.code === "auth_required") {
          expire();
          return;
        }
        // 状态对不上（409）：别人或派发器刚改了这条任务。原因照常显，再重取一次把页面带到现状。
        if (result.failure.status === 409)
          void queryClient.invalidateQueries({ queryKey: tasksKey(projectId) });
        failRow(task.id, explainFailure(result.failure, result.details));
        return;
      }
      writeTask(result.data.task);
    },
    [expire, failRow, projectId, queryClient, writeTask],
  );

  const tasksFailure = failureOf(tasks.data);
  // 取失败如实说（规格 Q-57）：不显示成「还没有」。没在取（没有要对着看的沙盒）时旧缓存里的失败不提。
  // 回执的失败不在这里：每条等人任务各取各的，失败常显在它自己那一行下面。
  const sandboxesFailure = needExtras ? failureOf(sandboxes.data) : null;
  // 没在取、取失败时沙盒清单给 undefined：清单上的失败已经常显，行里只少它管的那一块。
  const listProps = {
    projectId,
    sandboxes:
      needExtras && sandboxes.data?.ok === true ? sandboxes.data.data.sandboxes : undefined,
    rulings,
    pendingId,
    failures: rowFailures,
    redactions,
    notes,
    onAction: (task: QueueTask, action: TaskAction): void => void runAction(task, action),
  };
  const loading = split === undefined && tasksFailure === null;

  return (
    <>
      <PageHeader
        title={`任务队列 · ${displayNameOf(project)}`}
        actions={
          <Link
            to="/sessions/$projectId"
            params={{ projectId }}
            className={buttonClass({ variant: "ghost", size: "sm" })}
          >
            <MessagesSquare />
            回会话页
          </Link>
        }
      />
      <PageBody wide>
        <Panel title="在途的任务" icon={<ListTodo />}>
          {tasksFailure !== null ? (
            <Notice tone="error" title="任务清单拉取失败" requestId={tasksFailure.requestId}>
              {tasksFailure.detail}
            </Notice>
          ) : null}
          {sandboxesFailure !== null ? (
            <Notice tone="error" title="沙盒清单拉取失败" requestId={sandboxesFailure.requestId}>
              {sandboxesFailure.detail}
            </Notice>
          ) : null}
          {loading ? <p className="text-ink-2">正在取任务……</p> : null}
          {split !== undefined && split.open.length === 0 ? (
            <p className="text-ink-2">还没有在途的任务。在下面的框里写一段说明，入队第一条。</p>
          ) : null}
          {split !== undefined && split.open.length > 0 ? (
            <TaskList label="在途任务" tasks={split.open} {...listProps} />
          ) : null}
        </Panel>
        <Panel title="入队" icon={<Plus />}>
          <EnqueueForm projectId={projectId} onEnqueued={onEnqueued} onSessionExpired={expire} />
        </Panel>
        <Panel title="最近收场的" icon={<Inbox />}>
          {loading ? <p className="text-ink-2">正在取任务……</p> : null}
          {split !== undefined && split.finished.length === 0 ? (
            <p className="text-ink-2">最近没有收场的任务。</p>
          ) : null}
          {split !== undefined && split.finished.length > 0 ? (
            <TaskList label="最近收场" tasks={split.finished} {...listProps} />
          ) : null}
        </Panel>
      </PageBody>
    </>
  );
}
