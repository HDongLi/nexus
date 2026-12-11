import { projectNameOf, publicTimelinePosts, type MyFeedbackItem } from "./my-feedback.ts";
import { portalDisplayName, type PortalApp } from "./portal.ts";
import { displayNameOf, type Project } from "./projects.ts";

/**
 * 应用大厅「待我回应」提醒条与右侧原位意见抽屉的纯规则（2026-12-11 T-0124 设计 §4.2..§4.3）。
 */
export const DISMISSED_DONE_FEEDBACK_KEY = "nexus.portal.dismissedDoneFeedback";
export const DONE_REMINDER_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export interface FeedbackTargetOption {
  id: string;
  label: string;
}

export type PortalFeedbackReminder =
  | {
      kind: "questioned";
      count: number;
      target: MyFeedbackItem;
      promptText: string;
    }
  | {
      kind: "done";
      count: number;
      target: MyFeedbackItem;
    };

/** 抽屉内「我的意见」排序：将 `questioned` 待回应项置顶，其余保持服务端最新在前次序。 */
export function sortDrawerFeedbackItems(items: readonly MyFeedbackItem[]): MyFeedbackItem[] {
  const questioned: MyFeedbackItem[] = [];
  const rest: MyFeedbackItem[] = [];
  for (const item of items) {
    if (item.status === "questioned") questioned.push(item);
    else rest.push(item);
  }
  return [...questioned, ...rest];
}

export function selectPortalFeedbackReminder(
  items: readonly MyFeedbackItem[] | undefined,
  dismissedDoneIds: ReadonlySet<string>,
  nowMs: number = Date.now(),
): PortalFeedbackReminder | null {
  if (items === undefined || items.length === 0) return null;
  const questioned = items.filter((item) => item.status === "questioned");
  const firstQuestioned = questioned[0];
  if (firstQuestioned !== undefined) {
    const timeline = publicTimelinePosts(firstQuestioned.posts);
    let latestAnswer: string | undefined;
    for (let i = timeline.length - 1; i >= 0; i -= 1) {
      const post = timeline[i];
      if (post !== undefined && post.kind === "answer") {
        latestAnswer = post.text;
        break;
      }
    }
    return {
      kind: "questioned",
      count: questioned.length,
      target: firstQuestioned,
      promptText: latestAnswer ?? firstQuestioned.text,
    };
  }
  const recentDone = items.filter((item) => {
    if (item.status !== "done" || dismissedDoneIds.has(item.id)) return false;
    const updatedMs = Date.parse(item.updatedAt);
    return Number.isFinite(updatedMs) && nowMs - updatedMs <= DONE_REMINDER_WINDOW_MS;
  });
  const firstDone = recentDone[0];
  if (firstDone !== undefined) {
    return { kind: "done", count: recentDone.length, target: firstDone };
  }
  return null;
}

export function mergeFeedbackTargetOptions(
  portalApps: readonly Pick<PortalApp, "projectId" | "displayName" | "slug">[] | undefined,
  projects: readonly Project[] | undefined,
): FeedbackTargetOption[] {
  const seen = new Set<string>();
  const options: FeedbackTargetOption[] = [];
  for (const app of portalApps ?? []) {
    if (seen.has(app.projectId)) continue;
    seen.add(app.projectId);
    options.push({ id: app.projectId, label: portalDisplayName(app) });
  }
  for (const project of projects ?? []) {
    if (seen.has(project.id)) continue;
    seen.add(project.id);
    options.push({ id: project.id, label: displayNameOf(project) });
  }
  return options;
}

export function resolveFeedbackAppName(
  projectId: string,
  portalApps: readonly Pick<PortalApp, "projectId" | "displayName" | "slug">[] | undefined,
  projects: readonly Project[] | undefined,
): string {
  const portalFound = portalApps?.find((app) => app.projectId === projectId);
  if (portalFound !== undefined) return portalDisplayName(portalFound);
  return projectNameOf(projectId, projects);
}

export function readDismissedDoneFeedback(
  storage?: Pick<Storage, "getItem"> | null | undefined,
): string[] {
  try {
    const target =
      storage !== undefined ? storage : typeof window !== "undefined" ? window.localStorage : null;
    const raw = target?.getItem(DISMISSED_DONE_FEEDBACK_KEY);
    if (raw === null || raw === undefined) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is string => typeof entry === "string" && entry !== "");
  } catch {
    return [];
  }
}

export function recordDismissedDoneFeedback(
  ids: readonly string[],
  storage?: Pick<Storage, "getItem" | "setItem"> | null | undefined,
): string[] {
  const existing = readDismissedDoneFeedback(storage);
  const merged = [...new Set([...existing, ...ids.filter((id) => id !== "")])].slice(-100);
  try {
    const target =
      storage !== undefined ? storage : typeof window !== "undefined" ? window.localStorage : null;
    target?.setItem(DISMISSED_DONE_FEEDBACK_KEY, JSON.stringify(merged));
  } catch {
    // 隐私模式或配额受限时静默回退内存态。
  }
  return merged;
}
