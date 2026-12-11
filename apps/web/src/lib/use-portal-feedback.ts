import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, callApi, type Outcome } from "./api.ts";
import { explainFailure, type Explanation } from "./failure.ts";
import {
  FEEDBACK_POLL_MS,
  explainReplyFailure,
  explainSubmitFailure,
  prependMyItem,
  reopensOnReply,
  replaceMyItem,
  type FeedbackType,
  type MyFeedbackItem,
  type MyFeedbackList,
} from "./my-feedback.ts";
import {
  readDismissedDoneFeedback,
  recordDismissedDoneFeedback,
  selectPortalFeedbackReminder,
} from "./portal-feedback.ts";
import { useCurrentUser, useExpireSession } from "./session.ts";
import { useEndpoint, useOutcome } from "./use-endpoint.ts";
import {
  myFeedbackKey,
  type ReplyNoticeKind,
  type SubmitFeedbackInput,
} from "./use-my-feedback.ts";

const fetchMine = (): Promise<Outcome<MyFeedbackList>> =>
  callApi(() => api.GET("/api/v1/feedback/mine"));

/**
 * 应用大厅「待我回应」提醒条与右侧原位意见抽屉的数据钩子（2026-12-11 T-0124 设计 §4.2..§4.3）。
 * 100% 复用既有 GET /api/v1/feedback/mine、POST /api/v1/feedback 与 POST /api/v1/feedback/{id}/replies；
 * 仅在抽屉打开时懒加载 projects 与 people，确保 /apps 首屏零多余请求。
 */
export function usePortalFeedback(drawerOpen: boolean) {
  const queryClient = useQueryClient();
  const expire = useExpireSession();
  const me = useCurrentUser();
  const currentUserId = me.data?.id;

  const list = useOutcome([...myFeedbackKey], fetchMine, FEEDBACK_POLL_MS);
  const projects = useEndpoint(
    ["projects", "list"],
    () => api.GET("/api/v1/projects"),
    undefined,
    drawerOpen,
  );
  const people = useEndpoint(["people"], () => api.GET("/api/v1/people"), undefined, drawerOpen);

  const [retainedItems, setRetainedItems] = useState<MyFeedbackItem[] | undefined>(undefined);
  const [dismissedIds, setDismissedIds] = useState<string[]>(() => readDismissedDoneFeedback());
  const [submitting, setSubmitting] = useState(false);
  const [submitFailure, setSubmitFailure] = useState<Explanation | null>(null);
  const [submitSucceeded, setSubmitSucceeded] = useState(false);
  const [replyingId, setReplyingId] = useState<string | null>(null);
  const [itemFailures, setItemFailures] = useState<Record<string, Explanation>>({});
  const [itemNotices, setItemNotices] = useState<Record<string, ReplyNoticeKind>>({});

  useEffect(() => {
    setRetainedItems(undefined);
    setDismissedIds(readDismissedDoneFeedback());
    setSubmitFailure(null);
    setSubmitSucceeded(false);
    setItemFailures({});
    setItemNotices({});
  }, [currentUserId]);

  const listData = list.data;
  useEffect(() => {
    if (listData?.ok === true) setRetainedItems(listData.data.items);
  }, [listData]);

  const items = listData?.ok === true ? listData.data.items : retainedItems;
  const dismissedSet = useMemo(() => new Set(dismissedIds), [dismissedIds]);
  const reminder = useMemo(
    () => selectPortalFeedbackReminder(items, dismissedSet),
    [items, dismissedSet],
  );
  const questionedCount = useMemo(
    () => (items ?? []).filter((item) => item.status === "questioned").length,
    [items],
  );

  const dismissDoneReminder = useCallback((): void => {
    const doneIds = (items ?? []).filter((item) => item.status === "done").map((item) => item.id);
    if (doneIds.length === 0) return;
    setDismissedIds(recordDismissedDoneFeedback(doneIds));
  }, [items]);

  const resetSubmitBanner = useCallback((): void => {
    setSubmitFailure(null);
    setSubmitSucceeded(false);
  }, []);

  const submitFeedback = useCallback(
    async (input: SubmitFeedbackInput): Promise<MyFeedbackItem | null> => {
      setSubmitting(true);
      setSubmitFailure(null);
      setSubmitSucceeded(false);
      const outcome = await callApi(() =>
        api.POST("/api/v1/feedback", {
          body: {
            projectId: input.projectId,
            type: input.type as FeedbackType,
            text: input.text.trim(),
          },
        }),
      );
      setSubmitting(false);
      if (!outcome.ok) {
        if (outcome.failure.code === "auth_required") {
          expire();
          return null;
        }
        setSubmitFailure(explainSubmitFailure(outcome.failure, outcome.details));
        return null;
      }
      const created = outcome.data.item;
      setRetainedItems((cur) => (cur === undefined ? [created] : prependMyItem(cur, created)));
      queryClient.setQueryData<Outcome<MyFeedbackList>>([...myFeedbackKey], (old) =>
        old === undefined || !old.ok
          ? { ok: true, data: { items: [created] } }
          : { ok: true, data: { items: prependMyItem(old.data.items, created) } },
      );
      setSubmitSucceeded(true);
      void queryClient.invalidateQueries({ queryKey: [...myFeedbackKey] });
      return created;
    },
    [expire, queryClient],
  );

  const replyToItem = useCallback(
    async (item: MyFeedbackItem, text: string): Promise<boolean> => {
      if (replyingId === item.id) return false;
      setReplyingId(item.id);
      setItemFailures((cur) => {
        const next = { ...cur };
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
        setItemFailures((cur) => ({
          ...cur,
          [item.id]: explainReplyFailure(outcome.failure, outcome.details),
        }));
        return false;
      }
      const updated = outcome.data.item;
      setRetainedItems((cur) => (cur === undefined ? [updated] : replaceMyItem(cur, updated)));
      queryClient.setQueryData<Outcome<MyFeedbackList>>([...myFeedbackKey], (old) =>
        old === undefined || !old.ok
          ? old
          : { ok: true, data: { items: replaceMyItem(old.data.items, updated) } },
      );
      const kind: ReplyNoticeKind =
        reopensOnReply(item.status) && updated.status === "pending" ? "reopened" : "replied";
      setItemNotices((cur) => ({ ...cur, [item.id]: kind }));
      void queryClient.invalidateQueries({ queryKey: [...myFeedbackKey] });
      return true;
    },
    [expire, queryClient, replyingId],
  );

  return {
    currentUserId,
    items,
    listPending: list.isPending && items === undefined,
    listFailure:
      listData !== undefined && !listData.ok
        ? explainFailure(listData.failure, listData.details)
        : null,
    projects: projects.data?.ok === true ? projects.data.data.projects : undefined,
    projectsPending: drawerOpen && projects.isPending,
    people: people.data?.ok === true ? people.data.data.people : undefined,
    reminder,
    questionedCount,
    dismissDoneReminder,
    submitting,
    submitFailure,
    submitSucceeded,
    resetSubmitBanner,
    submitFeedback,
    replyingId,
    replyToItem,
    itemFailures,
    itemNotices,
  };
}

export type PortalFeedbackModel = ReturnType<typeof usePortalFeedback>;
