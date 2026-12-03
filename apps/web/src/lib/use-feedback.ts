import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { api, callApi, type Outcome } from "./api.ts";
import { explainFailure, type Explanation, type InspectionHit } from "./failure.ts";
import {
  acceptBody,
  armedKey,
  armedSentencesOf,
  feedbackListKey,
  feedbackQuery,
  FEEDBACK_POLL_MS,
  replaceItem,
  type Feedback,
  type FeedbackCounts,
  type FeedbackFilter,
  type FeedbackList,
  type TriageAction,
} from "./feedback.ts";
import { shortId } from "./people.ts";
import { redactedCount } from "./sessions.ts";
import { useExpireSession } from "./session.ts";
import { useEndpoint, useOutcome } from "./use-endpoint.ts";

/**
 * 意见分拣页的取数与四个动作（设计 11「页面」，2026-12-03 T-0094）。和 lib/feedback.ts 分开写是因为两份合起来
 * 过 400 行线（铁律 8）：那边是纯函数和单元测试，这边是钩子。
 * 节拍：徽章的计数 60 秒一轮，只在侧栏项挂载时取（管理员才有这一项）；清单在分拣页上 60 秒一轮，筛选一变换查询键；
 * 工程清单、账号清单进页面各一次，不轮询——清单要显示的工程名、提交人名由页面另问（规格 FB-39）。
 */

/** 计数那条查询的键：徽章和页面读同一份缓存。 */
export const feedbackCountsKey: readonly string[] = ["feedback", "counts"];

type Failed = Extract<Outcome<unknown>, { ok: false }>;

const fetchCounts = (): Promise<Outcome<FeedbackCounts>> =>
  callApi(() => api.GET("/api/v1/feedback/counts"));

/** 侧栏徽章的取数：计数这条查询唯一的取数处（设计 11「取数」那张表）。徽章取失败不画，不冒充零。 */
export function useFeedbackCounts() {
  return useOutcome([...feedbackCountsKey], fetchCounts, FEEDBACK_POLL_MS);
}

/**
 * 页面上那两个数：只订阅计数那条查询的缓存，自己不发请求——徽章在侧栏里替它取。
 * 徽章没挂着（不该发生：页面只给管理员挂载，徽章也是）时这里是 undefined，页面如实说在取。
 */
export function useCountsMirror(): Outcome<FeedbackCounts> | undefined {
  const query = useOutcome([...feedbackCountsKey], fetchCounts, undefined, false);
  return query.data;
}

const fetchList = (filter: FeedbackFilter): Promise<Outcome<FeedbackList>> =>
  callApi(() => api.GET("/api/v1/feedback", { params: { query: feedbackQuery(filter) } }));

/** 正在处理哪一个动作：一条意见同一时间只做一个。 */
export interface PendingAction {
  id: string;
  action: TriageAction;
}

/** 行下的两句常显（接受成功之后）：已入队的那条任务编号、脱敏了几处。 */
export interface ItemNote {
  queuedTask?: string;
  redacted?: number;
}

/** 一处取数的失败给人看的样子；取到了、或还没取回 null。 */
function failureOf<T>(outcome: Outcome<T> | undefined): Explanation | null {
  return outcome !== undefined && !outcome.ok
    ? explainFailure(outcome.failure, outcome.details)
    : null;
}

export function useFeedbackPage() {
  const queryClient = useQueryClient();
  const expire = useExpireSession();
  const [filter, setFilter] = useState<FeedbackFilter>({
    projectId: "",
    status: "",
    type: "",
  });
  const list = useOutcome(feedbackListKey(filter), () => fetchList(filter), FEEDBACK_POLL_MS);
  // 工程名、提交人名另问（规格 FB-39）。键同工程清单页、人员页：几处读同一份缓存。
  const projects = useEndpoint(["projects", "list"], () => api.GET("/api/v1/projects"));
  const accounts = useEndpoint(["users", "list"], () => api.GET("/api/v1/users"));
  const counts = useCountsMirror();

  // 清单每次取到都带着全池的计数：顺手写进计数那条查询的缓存，页面上不再各取各的（设计 11「取数」）。
  const listData = list.data;
  useEffect(() => {
    if (listData?.ok !== true) return;
    const next: Outcome<FeedbackCounts> = { ok: true, data: listData.data.counts };
    queryClient.setQueryData<Outcome<FeedbackCounts>>([...feedbackCountsKey], next);
  }, [listData, queryClient]);

  // 点开了哪些行：按编号记，轮询重画时留得住；筛选变了也不收起。
  const [expanded, setExpanded] = useState<Readonly<Record<string, true>>>({});
  // 行级的失败和 422 的命中按意见编号记账，常显在那一行底下（规格 FB-41）。
  const [failures, setFailures] = useState<Record<string, Explanation>>({});
  const [blockedHits, setBlockedHits] = useState<Record<string, InspectionHit[]>>({});
  // 两个两步确认钮的确认态那句，按「编号:动作」各记各的，常显在行下；哪一颗 8 秒内没点第二下就收它自己那一句
  // （ConfirmButton 的 onReset）。2026-12-03 审查 D-01：从前两颗共用一个槽，先点的到点会把后点的那句也收掉。
  const [armed, setArmed] = useState<Record<string, string>>({});
  const [notes, setNotes] = useState<Record<string, ItemNote>>({});
  const [pending, setPending] = useState<PendingAction | null>(null);

  const toggle = useCallback((id: string): void => {
    setExpanded((current) => {
      const next = { ...current };
      if (next[id] === true) delete next[id];
      else next[id] = true;
      return next;
    });
  }, []);

  const onArm = useCallback((id: string, action: TriageAction, sentence: string): void => {
    setArmed((current) => ({ ...current, [armedKey(id, action)]: sentence }));
  }, []);
  const onReset = useCallback((id: string, action: TriageAction): void => {
    setArmed((current) => {
      const next = { ...current };
      delete next[armedKey(id, action)];
      return next;
    });
  }, []);
  /**
   * 这一条武装过的句子一并收掉，只在动作区整套换掉时调（动作区卸载，或意见的状态变了、它跟着换一套）：
   * 行收起、这一条离开清单——ConfirmButton 卸载不调 onReset，不收的话再展开就留一句悬空的后果、而按钮
   * 不在确认态（审查 D-01 的第二幕）；点了接受的第一下再去追问，意见离开待分拣、接受的钮跟着卸载，
   * 那一句同样不该留着。动作发出去时不走这里：各人只收自己那一句（runAction，复核 R-01）。
   */
  const forgetArmed = useCallback((id: string): void => {
    setArmed((current) => {
      const next = { ...current };
      for (const key of Object.keys(next)) if (key.startsWith(`${id}:`)) delete next[key];
      return next;
    });
  }, []);
  /** 这一条此刻常显的几句后果，接受在前、驳回在后（哪一颗在确认态就有哪一句）。 */
  const armedOf = useCallback(
    (id: string): readonly string[] => armedSentencesOf(armed, id),
    [armed],
  );
  const forget = useCallback((id: string): void => {
    setFailures((current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    setBlockedHits((current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
  }, []);

  /** 动作带回的那条意见原位换掉（规格 FB-42：做完立刻用响应里那条重画）；去留和次序靠紧跟着的重取。 */
  const writeItem = useCallback(
    (item: Feedback): void => {
      const key = feedbackListKey(filter);
      queryClient.setQueryData<Outcome<FeedbackList>>(key, (old) =>
        old === undefined || !old.ok
          ? old
          : { ok: true, data: { ...old.data, items: replaceItem(old.data.items, item) } },
      );
      void queryClient.invalidateQueries({ queryKey: key });
      // 计数跟着变：作废它，徽章那头立刻重取。
      void queryClient.invalidateQueries({ queryKey: feedbackCountsKey });
    },
    [filter, queryClient],
  );

  /**
   * 一次失败落到行下：翻好的原因常显；登录没了送回登录页；409（别人刚改了它）、404 重取一次把页面带到现状——
   * 接受撞上 404 多半是工程删了，工程清单也重取，这一行从此显示「（工程已删除）」、接受点不动；422 另记命中的类型和次数。
   */
  const reportFailure = useCallback(
    (action: TriageAction, id: string, failed: Failed): void => {
      if (failed.failure.code === "auth_required") {
        expire();
        return;
      }
      if (failed.failure.status === 409 || failed.failure.status === 404) {
        void queryClient.invalidateQueries({ queryKey: feedbackListKey(filter) });
        if (action === "accept" && failed.failure.status === 404)
          void queryClient.invalidateQueries({ queryKey: ["projects", "list"] });
      }
      setFailures((current) => ({
        ...current,
        [id]: explainFailure(failed.failure, failed.details),
      }));
      if (failed.failure.code === "feedback_text_blocked")
        setBlockedHits((current) => ({ ...current, [id]: failed.details.hits ?? [] }));
    },
    [expire, filter, queryClient],
  );

  /**
   * 做一个动作。成功：用响应里那条重画、徽章跟上，回 true（表单据此清空）；
   * 失败：原因常显在这一条底下，回 false，文字留在框里让人改。
   */
  const runAction = useCallback(
    async (item: Feedback, action: TriageAction, text: string): Promise<boolean> => {
      const path = { feedbackId: item.id };
      setPending({ id: item.id, action });
      forget(item.id);
      // 只收这个动作自己那一句后果（复核 R-01，2026-12-04）：两颗确认钮的第二下只把自己复原、不调 onReset，
      // 所以接受、驳回发出去时替它收自己那句——任务当场收场、意见仍是待分拣的那一种（规格 FB-25）另两条路都不触发，
      // 全靠这一句。追问、备注没有自己的那一句，什么都不收：从前对任何动作都收，点了接受的第一下再记一条备注，
      // 接受那颗还在确认态、它那句却没了。别颗的那句跟着别颗的钮走，不在这里动。
      onReset(item.id, action);
      /** 请求落定：收掉在途；成功给回数据，失败落到行下、给回 null。 */
      const settled = <T>(result: Outcome<T>): T | null => {
        setPending(null);
        if (result.ok) return result.data;
        reportFailure(action, item.id, result);
        return null;
      };
      if (action === "accept") {
        const body = acceptBody(text);
        const result = settled(
          await callApi(() =>
            api.POST("/api/v1/feedback/{feedbackId}/accept", {
              params: { path },
              ...(Object.keys(body).length === 0 ? {} : { body }),
            }),
          ),
        );
        if (result === null) return false;
        writeItem(result.item);
        const hits = result.inspection?.hits;
        setNotes((current) => ({
          ...current,
          [item.id]: {
            // 任务当场就收场了的（规格 FB-25），返回的意见已是回到待分拣的样子：不说「已入队」，时间线里有那条通知。
            ...(result.item.status === "queued" ? { queuedTask: shortId(result.task.id) } : {}),
            ...(hits !== undefined && hits.length > 0 ? { redacted: redactedCount(hits) } : {}),
          },
        }));
        return true;
      }
      const body = { text: text.trim() };
      const result = settled(
        await callApi(() =>
          action === "reject"
            ? api.POST("/api/v1/feedback/{feedbackId}/reject", { params: { path }, body })
            : action === "question"
              ? api.POST("/api/v1/feedback/{feedbackId}/question", { params: { path }, body })
              : api.POST("/api/v1/feedback/{feedbackId}/note", { params: { path }, body }),
        ),
      );
      if (result === null) return false;
      writeItem(result.item);
      return true;
    },
    [forget, onReset, reportFailure, writeItem],
  );

  /**
   * 页头的刷新：清单、计数、工程清单、账号清单一并重取。后两条进页面只取一次、不轮询，取失败过的人靠这一下重试
   * （2026-12-03 审查 D-02：从前刷新不管它们，行里一直写「取不到」，只能重新进页面）。
   */
  const refetchList = list.refetch;
  const refresh = useCallback((): void => {
    void refetchList();
    void queryClient.invalidateQueries({ queryKey: feedbackCountsKey });
    void queryClient.invalidateQueries({ queryKey: ["projects", "list"] });
    void queryClient.invalidateQueries({ queryKey: ["users", "list"] });
  }, [refetchList, queryClient]);

  return {
    filter,
    setFilter,
    list: list.data,
    listPending: list.isPending,
    listFailure: failureOf(list.data),
    projects: projects.data?.ok === true ? projects.data.data.projects : undefined,
    projectsFailure: failureOf(projects.data),
    accounts: accounts.data?.ok === true ? accounts.data.data.accounts : undefined,
    accountsFailure: failureOf(accounts.data),
    counts: counts?.ok === true ? counts.data : undefined,
    countsFailure: failureOf(counts),
    expanded,
    toggle,
    failures,
    blockedHits,
    armedOf,
    notes,
    pending,
    onArm,
    onReset,
    forgetArmed,
    runAction,
    refresh,
  };
}

export type FeedbackPageModel = ReturnType<typeof useFeedbackPage>;
