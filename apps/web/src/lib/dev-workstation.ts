import type { StatusTone } from "@nexus/ui-kit";
import type { WorkbenchReceiptItem } from "./dev-workbench.ts";
import type { QueueTask } from "./queue.ts";
import type { Receipt } from "./receipt-inbox.ts";
import {
  activeSandboxes,
  sessionTitle,
  type Entry,
  type Sandbox,
  type Session,
} from "./sessions.ts";

/**
 * 双通道 `/dev` 工作台的工位投影与讨论转沙盒纯函数（2026-12-10 T-0114 设计 1B §3.2、§4.1）。
 */

export const TASK_NAME_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;
export const TASK_NAME_RULE = "名字是 1 到 40 个字母、数字、短横线或下划线";
export const SANDBOX_PROMPT_MAX_CODEPOINTS = 4_000;

const pad2 = (n: number): string => String(n).padStart(2, "0");

export function fallbackTaskShortName(now: Date = new Date()): string {
  const mm = pad2(now.getMonth() + 1);
  const dd = pad2(now.getDate());
  const hh = pad2(now.getHours());
  const min = pad2(now.getMinutes());
  return `task-${mm}${dd}-${hh}${min}`;
}

export function sanitizeTaskShortName(raw: string, now: Date = new Date()): string {
  const trimmed = raw.trim();
  if (TASK_NAME_PATTERN.test(trimmed)) return trimmed;
  const cleaned = trimmed
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return TASK_NAME_PATTERN.test(cleaned) ? cleaned : fallbackTaskShortName(now);
}

export interface DeriveSandboxDraftInput {
  session: Pick<Session, "id" | "kind" | "name">;
  entries: readonly Pick<Entry, "kind" | "text">[];
  now?: Date;
}

export interface SandboxDraft {
  task: string;
  prompt: string;
  sourceSessionId: string;
}

/** 按当前讨论会话智能预填沙盒短名、可编辑指令摘要与 `sourceSessionId`（设计 1B §3.2）。 */
export function deriveSandboxDraftFromTopic({
  session,
  entries,
  now = new Date(),
}: DeriveSandboxDraftInput): SandboxDraft {
  const task =
    session.kind === "chat" && TASK_NAME_PATTERN.test(session.name)
      ? session.name
      : sanitizeTaskShortName(session.name, now);
  const topicLabel = session.kind === "main" || session.name === "" ? "主会话" : session.name;

  let latestUser = "";
  let latestAssistant = "";
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry === undefined) continue;
    const text = entry.text.trim();
    if (text === "") continue;
    if (latestUser === "" && entry.kind === "user") latestUser = text;
    if (latestAssistant === "" && entry.kind === "assistant") latestAssistant = text;
    if (latestUser !== "" && latestAssistant !== "") break;
  }

  const sections: string[] = [`按讨论（${topicLabel}）执行沙盒施工：`];
  if (latestUser !== "") sections.push(`【讨论诉求】\n${latestUser}`);
  if (latestAssistant !== "") sections.push(`【方案摘要】\n${latestAssistant}`);
  if (latestUser === "" && latestAssistant === "") {
    sections.push("请在此补充需要落地的具体代码变更。");
  }
  const prompt = [...sections.join("\n\n")].slice(0, SANDBOX_PROMPT_MAX_CODEPOINTS).join("");
  return { task, prompt, sourceSessionId: session.id };
}

export type WorkstationStage = "blocked" | "ready_to_merge" | "building" | "queued";

export interface WorkstationCardModel {
  key: string;
  stage: WorkstationStage;
  stageLabel: string;
  stageTone: StatusTone;
  sandbox: Sandbox | undefined;
  task: QueueTask | undefined;
  session: Session | undefined;
  receipt: Receipt | null;
  receiptUnread: boolean;
  sourceSessionId: string | null;
  sourceSessionLabel: string | null;
  createdAt: string;
}

export interface BuildWorkstationCardsInput {
  tasks: readonly QueueTask[];
  sandboxes: readonly Sandbox[];
  sessions: readonly Session[];
  receipts: readonly WorkbenchReceiptItem[];
  rulingReceipts?: ReadonlyMap<number, Receipt>;
}

export interface WorkstationBoardProjection {
  activeCards: WorkstationCardModel[];
  mergedCards: WorkstationCardModel[];
}

const STAGE_RANK: Record<WorkstationStage, number> = {
  blocked: 0,
  ready_to_merge: 1,
  building: 2,
  queued: 3,
};

function resolveSourceMeta(
  box: Sandbox | undefined,
  task: QueueTask | undefined,
  sessionById: ReadonlyMap<string, Session>,
): { sourceSessionId: string | null; sourceSessionLabel: string | null } {
  const raw = box?.sourceSessionId ?? task?.sourceSessionId ?? null;
  if (raw === null || raw === "") return { sourceSessionId: null, sourceSessionLabel: null };
  const found = sessionById.get(raw);
  return {
    sourceSessionId: raw,
    sourceSessionLabel: found !== undefined ? sessionTitle(found) : "历史讨论",
  };
}

function classifySandboxStage(
  box: Sandbox,
  task: QueueTask | undefined,
  session: Session | undefined,
  receipt: Receipt | null,
): { stage: WorkstationStage; stageLabel: string; stageTone: StatusTone } {
  const working = session?.working === true || session?.status === "starting";
  const boxFailed = box.state === "conflict" || box.state === "missing" || box.state === "unknown";
  if (boxFailed || task?.status === "failed") {
    return { stage: "blocked", stageLabel: "受阻待确认", stageTone: "fail" };
  }
  if (task?.status === "waiting") {
    return { stage: "blocked", stageLabel: "受阻待确认", stageTone: "warn" };
  }
  if (!working && task?.status !== "running" && receipt !== null) {
    if (receipt.status === "failed") {
      return { stage: "blocked", stageLabel: "受阻待确认", stageTone: "fail" };
    }
    if (receipt.status === "blocked" || receipt.asks.length > 0) {
      return { stage: "blocked", stageLabel: "受阻待确认", stageTone: "warn" };
    }
  }
  if (
    !working &&
    (receipt?.status === "done" ||
      task?.status === "done" ||
      ((box.state === "ready" || box.state === "resolved") && task?.status !== "running"))
  ) {
    return { stage: "ready_to_merge", stageLabel: "完工待合入", stageTone: "ok" };
  }
  const activeTone: StatusTone =
    working || task?.status === "running" || box.state === "dirty" ? "ok" : "neutral";
  return { stage: "building", stageLabel: "沙盒施工中", stageTone: activeTone };
}

/** 将队列任务与沙盒按 `sandboxId` 去重合并，投影为四阶段活跃工位与近期已合入工位（设计 1B §4.1）。 */
export function buildWorkstationCards({
  tasks,
  sandboxes,
  sessions,
  receipts,
  rulingReceipts,
}: BuildWorkstationCardsInput): WorkstationBoardProjection {
  const sessionById = new Map<string, Session>(sessions.map((s) => [s.id, s]));
  const receiptBySeq = new Map<number, WorkbenchReceiptItem>();
  for (const item of receipts) receiptBySeq.set(item.receipt.seq, item);
  for (const [seq, receipt] of rulingReceipts?.entries() ?? []) {
    if (!receiptBySeq.has(seq)) receiptBySeq.set(seq, { receipt, unread: false });
  }
  const allReceiptsDesc = [...receiptBySeq.values()].sort((a, b) => b.receipt.seq - a.receipt.seq);

  const findReceipt = (
    box: Sandbox | undefined,
    task: QueueTask | undefined,
  ): { receipt: Receipt | null; unread: boolean } => {
    if (task?.status === "waiting" && task.waitingReceiptSeq !== null) {
      const hit = receiptBySeq.get(task.waitingReceiptSeq);
      if (hit !== undefined) return { receipt: hit.receipt, unread: hit.unread };
    }
    if (box === undefined) return { receipt: null, unread: false };
    const hit = allReceiptsDesc.find(
      (item) => item.receipt.sandboxId === box.id || item.receipt.sessionId === box.sessionId,
    );
    return hit !== undefined
      ? { receipt: hit.receipt, unread: hit.unread }
      : { receipt: null, unread: false };
  };

  const activeBoxes = activeSandboxes(sandboxes).filter((b) => b.state !== "discarded");
  const mergedBoxes = sandboxes.filter((b) => b.state === "merged");
  const knownBoxIds = new Set<string>([...activeBoxes, ...mergedBoxes].map((b) => b.id));

  const taskBySandboxId = new Map<string, QueueTask>();
  const rankTask = (t: QueueTask): number =>
    t.status === "waiting" || t.status === "running" || t.status === "queued" ? 0 : 1;
  for (const task of tasks) {
    if (task.sandboxId === "") continue;
    const prev = taskBySandboxId.get(task.sandboxId);
    if (prev === undefined || rankTask(task) < rankTask(prev)) {
      taskBySandboxId.set(task.sandboxId, task);
    }
  }

  const activeCards: WorkstationCardModel[] = [];
  const consumedTaskIds = new Set<string>();

  for (const box of activeBoxes) {
    const pairedTask = taskBySandboxId.get(box.id);
    if (pairedTask !== undefined) consumedTaskIds.add(pairedTask.id);
    const session = sessionById.get(box.sessionId);
    const { receipt, unread } = findReceipt(box, pairedTask);
    const { stage, stageLabel, stageTone } = classifySandboxStage(
      box,
      pairedTask,
      session,
      receipt,
    );
    const source = resolveSourceMeta(box, pairedTask, sessionById);
    activeCards.push({
      key: `sandbox:${box.id}`,
      stage,
      stageLabel,
      stageTone,
      sandbox: box,
      task: pairedTask,
      session,
      receipt,
      receiptUnread: unread,
      ...source,
      createdAt: pairedTask?.createdAt ?? box.createdAt,
    });
  }

  for (const task of tasks) {
    if (consumedTaskIds.has(task.id)) continue;
    if (task.sandboxId !== "" && knownBoxIds.has(task.sandboxId)) continue;
    if (task.status !== "queued" && task.status !== "waiting" && task.status !== "failed") continue;
    const isQueued = task.status === "queued";
    const { receipt, unread } = isQueued
      ? { receipt: null, unread: false }
      : findReceipt(undefined, task);
    const source = resolveSourceMeta(undefined, task, sessionById);
    activeCards.push({
      key: `task:${task.id}`,
      stage: isQueued ? "queued" : "blocked",
      stageLabel: isQueued ? "排队中" : "受阻待确认",
      stageTone: isQueued ? "neutral" : task.status === "failed" ? "fail" : "warn",
      sandbox: undefined,
      task,
      session: undefined,
      receipt,
      receiptUnread: unread,
      ...source,
      createdAt: task.createdAt,
    });
  }

  activeCards.sort((a, b) => STAGE_RANK[a.stage] - STAGE_RANK[b.stage]);

  const mergedCards: WorkstationCardModel[] = mergedBoxes
    .map((box) => {
      const pairedTask = taskBySandboxId.get(box.id);
      const { receipt, unread } = findReceipt(box, pairedTask);
      return {
        key: `merged:${box.id}`,
        stage: "ready_to_merge" as const,
        stageLabel: "已合入",
        stageTone: "neutral" as const,
        sandbox: box,
        task: pairedTask,
        session: sessionById.get(box.sessionId),
        receipt,
        receiptUnread: unread,
        ...resolveSourceMeta(box, pairedTask, sessionById),
        createdAt: box.mergedAt ?? box.createdAt,
      };
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  return { activeCards, mergedCards };
}
