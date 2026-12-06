import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { api, callApi, type Outcome } from "./api.ts";
import { explainFailure, type Explanation } from "./failure.ts";
import {
  EMPTY_FILTER,
  FEEDBACK_POLL_MS,
  applyLikeToItems,
  explainLikeFailure,
  explainReplyFailure,
  explainSubmitFailure,
  prependMyItem,
  reopensOnReply,
  replaceMyItem,
  type FeedbackFilter,
  type FeedbackType,
  type MyFeedbackItem,
  type MyFeedbackList,
} from "./my-feedback.ts";
import { useCurrentUser, useExpireSession } from "./session.ts";
import { useEndpoint, useOutcome } from "./use-endpoint.ts";

/**
 * 用户侧意见页 `/my-feedback` 的取数与交互钩子（2026-12-06，规格 FB-01..FB-15）。
 * 只调用户侧路由：GET /api/v1/feedback/mine、POST /api/v1/feedback、
 * PUT /api/v1/feedback/{feedbackId}/like、POST /api/v1/feedback/{feedbackId}/replies，
 * 辅以用户可见的 GET /api/v1/projects 与同事名录 GET /api/v1/people，不发任何管理员请求。
 * 后续刷新失败（如 500）时保留已经展示出的列表行，同时常显错误 Notice（带请求号）。
 */

export const myFeedbackKey: readonly string[] = ["feedback", "mine"];

export interface SubmitFeedbackInput {
  projectId: string;
  type: FeedbackType;
  text: string;
}

export type ReplyNoticeKind = "replied" | "reopened";

const fetchMine = (): Promise<Outcome<MyFeedbackList>> =>
  callApi(() => api.GET("/api/v1/feedback/mine"));

function failureOf<T>(outcome: Outcome<T> | undefined): Explanation | null {
  return outcome !== undefined && !outcome.ok
    ? explainFailure(outcome.failure, outcome.details)
    : null;
}

export function useMyFeedbackPage() {
  const queryClient = useQueryClient();
  const expire = useExpireSession();
  const me = useCurrentUser();
  const currentUserId = me.data?.id;

  const list = useOutcome([...myFeedbackKey], fetchMine, FEEDBACK_POLL_MS);
  const projects = useEndpoint(["projects", "list"], () => api.GET("/api/v1/projects"));
  const people = useEndpoint(["people"], () => api.GET("/api/v1/people"));

  // 保留最近一次成功的清单：后续刷新撞上 500 或断网时继续展示已有行，同时常显拉取失败提示。
  const [retainedItems, setRetainedItems] = useState<MyFeedbackItem[] | undefined>(undefined);
  const [filter, setFilter] = useState<FeedbackFilter>(EMPTY_FILTER);
  const [expanded, setExpanded] = useState<Readonly<Record<string, true>>>({});

  const [submitting, setSubmitting] = useState(false);
  const [submitFailure, setSubmitFailure] = useState<Explanation | null>(null);
  const [submitSucceeded, setSubmitSucceeded] = useState(false);

  const [likingId, setLikingId] = useState<string | null>(null);
  const [replyingId, setReplyingId] = useState<string | null>(null);
  const [itemFailures, setItemFailures] = useState<Record<string, Explanation>>({});
  const [itemNotices, setItemNotices] = useState<Record<string, ReplyNoticeKind>>({});

  // 切换账号时清掉上一个账号的保留行与局部状态。
  useEffect(() => {
    setRetainedItems(undefined);
    setExpanded({});
    setSubmitFailure(null);
    setSubmitSucceeded(false);
    setItemFailures({});
    setItemNotices({});
  }, [currentUserId]);

  const listData = list.data;
  useEffect(() => {
    if (listData?.ok === true) {
      setRetainedItems(listData.data.items);
    }
  }, [listData]);

  const items = listData?.ok === true ? listData.data.items : retainedItems;

  const toggle = useCallback((id: string): void => {
    setExpanded((current) => {
      const next = { ...current };
      if (next[id] === true) delete next[id];
      else next[id] = true;
      return next;
    });
  }, []);

  const clearItemFailure = useCallback((id: string): void => {
    setItemFailures((current) => {
      if (current[id] === undefined) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
  }, []);

  const updateCachedItems = useCallback(
    (updater: (current: readonly MyFeedbackItem[]) => MyFeedbackItem[]): void => {
      setRetainedItems((current) => (current === undefined ? current : updater(current)));
      queryClient.setQueryData<Outcome<MyFeedbackList>>([...myFeedbackKey], (old) =>
        old === undefined || !old.ok ? old : { ok: true, data: { items: updater(old.data.items) } },
      );
    },
    [queryClient],
  );

  const submitFeedback = useCallback(
    async (input: SubmitFeedbackInput): Promise<boolean> => {
      setSubmitting(true);
      setSubmitFailure(null);
      setSubmitSucceeded(false);
      const outcome = await callApi(() =>
        api.POST("/api/v1/feedback", {
          body: {
            projectId: input.projectId,
            type: input.type,
            text: input.text.trim(),
          },
        }),
      );
      setSubmitting(false);
      if (!outcome.ok) {
        if (outcome.failure.code === "auth_required") {
          expire();
          return false;
        }
        if (outcome.failure.status === 404) {
          void queryClient.invalidateQueries({ queryKey: ["projects", "list"] });
        }
        setSubmitFailure(explainSubmitFailure(outcome.failure, outcome.details));
        return false;
      }
      const created = outcome.data.item;
      setRetainedItems((current) =>
        current === undefined ? [created] : prependMyItem(current, created),
      );
      queryClient.setQueryData<Outcome<MyFeedbackList>>([...myFeedbackKey], (old) =>
        old === undefined || !old.ok
          ? { ok: true, data: { items: [created] } }
          : { ok: true, data: { items: prependMyItem(old.data.items, created) } },
      );
      setExpanded((current) => ({ ...current, [created.id]: true }));
      setSubmitSucceeded(true);
      void queryClient.invalidateQueries({ queryKey: [...myFeedbackKey] });
      return true;
    },
    [expire, queryClient],
  );

  const toggleLike = useCallback(
    async (item: MyFeedbackItem): Promise<void> => {
      if (likingId === item.id) return;
      setLikingId(item.id);
      clearItemFailure(item.id);
      const outcome = await callApi(() =>
        api.PUT("/api/v1/feedback/{feedbackId}/like", {
          params: { path: { feedbackId: item.id } },
          body: { liked: !item.liked },
        }),
      );
      setLikingId(null);
      if (!outcome.ok) {
        if (outcome.failure.code === "auth_required") {
          expire();
          return;
        }
        if (outcome.failure.status === 404) {
          void queryClient.invalidateQueries({ queryKey: [...myFeedbackKey] });
          void queryClient.invalidateQueries({ queryKey: ["projects", "list"] });
        }
        setItemFailures((current) => ({
          ...current,
          [item.id]: explainLikeFailure(outcome.failure, outcome.details),
        }));
        return;
      }
      updateCachedItems((current) => applyLikeToItems(current, item.id, outcome.data));
    },
    [clearItemFailure, expire, likingId, queryClient, updateCachedItems],
  );

  const replyToItem = useCallback(
    async (item: MyFeedbackItem, text: string): Promise<boolean> => {
      if (replyingId === item.id) return false;
      setReplyingId(item.id);
      clearItemFailure(item.id);
      setItemNotices((current) => {
        if (current[item.id] === undefined) return current;
        const next = { ...current };
        delete next[item.id];
        return next;
      });
      const outcome = await callApi(() =>
        api.POST("/api/v1/feedback/{feedbackId}/replies", {
          params: { path: { feedbackId: item.id } },
          body: { text: text.trim() },
        }),
      );
      setReplyingId(null);
      if (!outcome.ok) {
        if (outcome.failure.code === "auth_required") {
          expire();
          return false;
        }
        if (outcome.failure.status === 409 || outcome.failure.status === 404) {
          void queryClient.invalidateQueries({ queryKey: [...myFeedbackKey] });
        }
        setItemFailures((current) => ({
          ...current,
          [item.id]: explainReplyFailure(outcome.failure, outcome.details),
        }));
        return false;
      }
      const updated = outcome.data.item;
      updateCachedItems((current) => replaceMyItem(current, updated));
      const kind: ReplyNoticeKind =
        reopensOnReply(item.status) && updated.status === "pending" ? "reopened" : "replied";
      setItemNotices((current) => ({ ...current, [item.id]: kind }));
      void queryClient.invalidateQueries({ queryKey: [...myFeedbackKey] });
      return true;
    },
    [clearItemFailure, expire, queryClient, replyingId, updateCachedItems],
  );

  const refetchMine = list.refetch;
  const refresh = useCallback((): void => {
    void refetchMine();
    void queryClient.invalidateQueries({ queryKey: ["projects", "list"] });
    void queryClient.invalidateQueries({ queryKey: ["people"] });
  }, [queryClient, refetchMine]);

  return {
    currentUserId,
    items,
    listPending: list.isPending && items === undefined,
    listFailure: failureOf(listData),
    projects: projects.data?.ok === true ? projects.data.data.projects : undefined,
    projectsPending: projects.isPending,
    projectsFailure: failureOf(projects.data),
    people: people.data?.ok === true ? people.data.data.people : undefined,
    filter,
    setFilter,
    expanded,
    toggle,
    submitting,
    submitFailure,
    submitSucceeded,
    submitFeedback,
    likingId,
    toggleLike,
    replyingId,
    replyToItem,
    itemFailures,
    itemNotices,
    refresh,
  };
}

export type MyFeedbackPageModel = ReturnType<typeof useMyFeedbackPage>;
