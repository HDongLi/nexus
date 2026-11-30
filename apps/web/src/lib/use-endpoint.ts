import type { CallResult } from "@nexus/api-client";
import { useQueries, useQuery, type Query } from "@tanstack/react-query";
import { useLocation } from "@tanstack/react-router";
import { callApi, type Outcome } from "./api.ts";
import { useExpireSession } from "./session.ts";

/**
 * 调一个接口：成功的给数据，失败的给翻好的原因。页面只管显示。
 * 失败只看有没有数据：响应体读不出来的时候，error 也是空的。
 * 要活着刷新的查询给轮询间隔（毫秒）：总览 5 秒、会话页的清单各 5 秒（设计 04「页面」）。
 */
export function useEndpoint<T>(
  key: string[],
  call: () => Promise<CallResult & { data?: T }>,
  refetchInterval?: number | false,
  enabled?: boolean,
) {
  return useOutcome(key, () => callApi(call), refetchInterval, enabled);
}

/**
 * 同 useEndpoint，但取数函数自己交回 Outcome（useEndpoint 就是它包一层 callApi）。
 * 401 送回登录页、轮询、启不启用三样与 useEndpoint 同一套。
 * 不启用时不发请求：要等别的数据到了才知道该不该问的查询用它（缺省启用）。
 * 一次要好几条、条数要到运行时才知道的，走下面的 useOutcomes。
 * 2026-11-30（T-0053）：轮询间隔可以按这条查询此刻的数据定（同 useOutcomes 的 refetch：有在途的 2 秒、
 * 收场后停）；可以给新鲜期——同一条查询被两处读、其中一处要「放了 30 秒才算旧」时用。老调用不变。
 */
export function useOutcome<T>(
  key: string[],
  fetch: () => Promise<Outcome<T>>,
  refetchInterval?: number | false | ((query: Query<Outcome<T>>) => number | false),
  enabled?: boolean,
  staleTime?: number,
) {
  const expire = useExpireSession();
  const href = useLocation({ select: (location) => location.href });
  return useQuery({
    queryKey: key,
    queryFn: async (): Promise<Outcome<T>> => {
      const outcome = await fetch();
      // 人坐在页面上没动，会话却没了（别处改了口令、账号被停用）：受保护的接口一回来就是 401，
      // 不让人对着一张出错的页面找出口，直接送回登录页。
      if (!outcome.ok && outcome.failure.code === "auth_required") expire(href);
      return outcome;
    },
    // exactOptionalPropertyTypes 在册：不给轮询时这个键干脆不出场，不带 undefined 上阵。
    ...(refetchInterval === undefined ? {} : { refetchInterval }),
    ...(enabled === false ? { enabled: false } : {}),
    ...(staleTime === undefined ? {} : { staleTime }),
  });
}

/** useOutcomes 的一条查询：键、取数函数，和可选的「多久重取一次」。 */
export interface OutcomeQuery<T> {
  key: readonly string[];
  fetch: () => Promise<Outcome<T>>;
  /**
   * 多久重取一次（毫秒），按这条查询此刻的数据定：回 false 就不再重取。不给就只取一次。
   * 队列页按序号取的那份回执：取到了回 false——一份回执不会变；没取到照 5 秒一轮再试。
   */
  refetch?: (data: Outcome<T> | undefined) => number | false;
}

/**
 * 同 useOutcome，一次管几条（2026-11-30 T-0043：队列页给每条「等人且带着回执序号」的任务按序号各取一份回执）。
 * 有几条、各带什么键，要等任务清单到了才知道，成不了几个固定的钩子调用，所以走 useQueries；回包与传入的同序。
 * 缓存一律当作新鲜的（新鲜期无穷）：取到了的数据不会因为这一行重挂、人切回页面再取一遍，要再取只能靠 refetch。
 */
export function useOutcomes<T>(queries: readonly OutcomeQuery<T>[]) {
  const expire = useExpireSession();
  const href = useLocation({ select: (location) => location.href });
  return useQueries({
    queries: queries.map((query) => {
      const refetch = query.refetch;
      return {
        queryKey: query.key,
        queryFn: async (): Promise<Outcome<T>> => {
          const outcome = await query.fetch();
          if (!outcome.ok && outcome.failure.code === "auth_required") expire(href);
          return outcome;
        },
        staleTime: Number.POSITIVE_INFINITY,
        ...(refetch === undefined
          ? {}
          : { refetchInterval: (running: Query<Outcome<T>>) => refetch(running.state.data) }),
      };
    }),
  });
}
