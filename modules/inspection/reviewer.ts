import type { EventRecord } from "@nexus/event-log";
import { platformCaller, type MessageInspected } from "@nexus/sessions";
import type { TimerHandle, Timers } from "@nexus/timers";
import { randomUUID } from "node:crypto";
import { MODEL_FLAGGED, MODEL_UNANSWERED, type UnansweredReason } from "./events.ts";
import { askModel, listModels } from "./model-client.ts";
import {
  codepoints,
  confidenceFromReply,
  flaggedNotice,
  hasTrigger,
  readModelsReply,
  type ConfigValues,
} from "./rules.ts";
import type { InspectionLog, SessionNotices } from "./shared.ts";

/**
 * 模型层的后台工作（规格 IN-22 到 IN-26；设计 12「模型层的后台工作」，2026-12-03 T-0095）。
 * 它不是线程：入口 `review(input)` 叫一声就回，不等待、不抛——它在**事务提交之后**跑，请求早就回了 201。
 * 和队列的派发器、探活同一个纪律（Q-45、任务书条款 15）：不占线程；定时器只经构造参数 timers 设与清；
 * 关停钩子清；不写任何库里的状态（事件和轨迹条目落定了才算数），所以不需要启动对账。
 *
 * 问不问（IN-23，次序从便宜的到贵的，任何一条不成立就不问、什么都不记）：平台没有在关停；闸开着；模型层开着、
 * 地址和凭据都配了；规则层没有命中；文本不超过上限；文本带触发词。只看进方向——出方向根本不会调到这里。
 * 前三样（闸、模型层开关、地址和凭据）判两次：入队时一次，从队列里取出来时再一次——排队期间管理员关了闸或模型层，
 * 排着的那一条丢掉，不问不记（规格 IN-14「模型层也不跑」；2026-12-03 审查 review-12 的 D-04，编排者裁决按规格字面）。
 * 在途的那一条拦不住（请求已经发出去了），照旧跑完。
 *
 * 上限：同时在途至多 maxInFlight，等着的至多 maxQueued（先来先问）；排满了再来的丢掉，记一行警告（不带正文，一分钟内只记第一行）。
 * 排着的不占定时器；超时的计时从发出去那一刻起算。
 */

export interface ReviewerState {
  inFlight: number;
  queued: number;
  stopping: boolean;
  /** 最近一次没答上的时刻和原因（每次都更新）；重启从空开始。 */
  lastUnanswered: { at: Date; reason: UnansweredReason } | undefined;
}

export interface Reviewer {
  /** 一条消息落了轨迹之后叫一声（会话模块的回调经组合根接进来）。不等待、不抛。 */
  review(input: MessageInspected): void;
  /** 没有在途、没有排队时兑现。测试用它等，不睡固定时长。 */
  whenIdle(): Promise<void>;
  /** 关停：排着的丢掉、在途的中止（它们什么都不记），至多等 shutdownWaitMs。 */
  shutdown(): Promise<void>;
  state(): ReviewerState;
}

export interface ReviewerDeps {
  now(): Date;
  timers: Timers;
  log: InspectionLog;
  sessions: SessionNotices;
  credential: string | undefined;
  tuning: {
    maxInFlight: number;
    maxQueued: number;
    reviewMaxCodepoints: number;
    replyMaxBytes: number;
    shutdownWaitMs: number;
    unansweredEventMs: number;
    dropWarnMs: number;
  };
  /** 此刻的配置快照（同步读，不读库）。 */
  config(): ConfigValues;
  /** 探活记下的自报模型名；没有就是空串。 */
  model(): string;
  /** 发一条事件，各在自己的事务里（一条 emit，不进别人的事务）。 */
  emit(type: string, payload: unknown, traceId: string): Promise<EventRecord>;
}

interface Job {
  readonly input: MessageInspected;
  readonly controller: AbortController;
  /** 这一条问一次的预算到点了（和关停的中止分开记：出站客户端只看得到信号被中止）。 */
  timedOut: boolean;
}

export function createReviewer(deps: ReviewerDeps): Reviewer {
  const active = new Set<Promise<void>>();
  const jobs = new Map<Promise<void>, Job>();
  const queue: Job[] = [];
  let stopping = false;
  let lastUnanswered: ReviewerState["lastUnanswered"];
  /** 每种原因上一条事件是什么时候发的（限流的账，重启从空开始：重启后的第一条没答上一定发事件）。 */
  const lastEmitted = new Map<UnansweredReason, number>();
  let lastDropWarn = Number.NEGATIVE_INFINITY;

  /** 此刻问不问的前三样：闸开着，模型层开着、地址和凭据都配了。入队时和出队时各看一眼。 */
  const allowed = (): boolean => {
    const config = deps.config();
    return (
      config.enabled && config.modelEnabled && config.url !== "" && deps.credential !== undefined
    );
  };

  const unanswered = async (
    input: MessageInspected,
    reason: UnansweredReason | "aborted",
  ): Promise<void> => {
    // 关停时被中止：什么都不记（设计 12「一次问的后局」的最后一行）。
    if (stopping || reason === "aborted") return;
    const at = deps.now();
    // 「最近一次没答上」每次都更新成这一次的（60 秒内连着三次不通，它是第三次的时刻）。
    lastUnanswered = { at, reason };
    const last = lastEmitted.get(reason);
    if (last !== undefined && at.getTime() - last < deps.tuning.unansweredEventMs) return;
    lastEmitted.set(reason, at.getTime());
    await deps.emit(
      MODEL_UNANSWERED,
      { reason, projectId: input.projectId },
      input.traceId ?? randomUUID(),
    );
  };

  const flagged = async (input: MessageInspected, confidence: number): Promise<void> => {
    let traceId = input.traceId;
    if (traceId === undefined) {
      // 没有请求号的（平台发的）安检自己铸一个，记进日志（设计 12「事件」）。
      traceId = randomUUID();
      deps.log.info?.(
        { projectId: input.projectId, requestId: traceId },
        "那条消息没有请求号，安检自己铸了一个",
      );
    }
    // 先发事件、后写条目：事件是审计上留得住的那一份，条目是给人看的投影；条目写不成只是少一句提示。
    await deps.emit(
      MODEL_FLAGGED,
      {
        sessionId: input.sessionId,
        projectId: input.projectId,
        confidence,
        traceId,
      },
      traceId,
    );
    const result = await deps.sessions.appendSystemEntry(
      platformCaller(),
      input.sessionId,
      flaggedNotice(input.seq, confidence),
    );
    if (result.kind === "missing") {
      deps.log.info?.(
        { sessionId: input.sessionId, requestId: traceId },
        "判了疑似，可那条会话已经不在了：事件已经发了，条目不补",
      );
    }
  };

  /** 一次问的后局（设计 12 的表）：答了低于阈值什么都不记；不低于阈值是疑似；连不上、非 2xx、超时、答得不合法是没答上；关停时被中止什么都不记。 */
  async function ask(job: Job): Promise<void> {
    const { input } = job;
    const config = deps.config();
    // 超时的计时从发出去那一刻起算：列出模型和问一次两步合用同一个 timeoutMs。到点记下「是预算到点」再中止信号——
    // 出站客户端只看得到信号被中止，关停的中止和超时的中止在这里分。出站客户端自己那只定时器给足整个预算，兜底用。
    const timer = deps.timers.set(() => {
      job.timedOut = true;
      job.controller.abort();
    }, config.timeoutMs);
    const options = {
      timers: deps.timers,
      timeoutMs: config.timeoutMs,
      signal: job.controller.signal,
      maxBytes: deps.tuning.replyMaxBytes,
    };
    const endpoint = { base: config.url, credential: deps.credential ?? "" };
    // 中止落定的那一种：预算到点了是 timeout，别的（关停）是 aborted。
    const reasonOf = (reason: UnansweredReason | "aborted"): UnansweredReason | "aborted" =>
      reason === "aborted" && job.timedOut ? "timeout" : reason;
    try {
      let model = deps.model();
      if (model === "") {
        // 问的时候还没有自报的模型名（探活没成功过）：先问一次「列出模型」。
        const listed = await listModels(endpoint, options);
        if (!listed.ok) return await unanswered(input, reasonOf(listed.reason));
        model = readModelsReply(listed.json)?.model ?? "";
      }
      const reply = await askModel(endpoint, options, model, input.text);
      if (stopping) return;
      if (!reply.ok) return await unanswered(input, reasonOf(reply.reason));
      const confidence = confidenceFromReply(reply.json);
      if (confidence === undefined) return await unanswered(input, "bad-answer");
      // 答了，置信度低于阈值：什么都不记（消息早就发出去了，没有可疑之处）。
      if (confidence >= config.threshold) await flagged(input, confidence);
    } finally {
      deps.timers.clear(timer);
    }
  }

  function start(job: Job): void {
    const flight = ask(job)
      .catch((err: unknown) => {
        // 一次问的异常不拖死别的；这一条按没答上处理不了（不知道是哪一步），只记日志。
        deps.log.error(
          { err, projectId: job.input.projectId, requestId: job.input.traceId },
          "这一次问模型层没有跑完",
        );
      })
      .finally(() => {
        active.delete(flight);
        jobs.delete(flight);
        pump();
      });
    active.add(flight);
    jobs.set(flight, job);
  }

  function pump(): void {
    while (!stopping && active.size < deps.tuning.maxInFlight && queue.length > 0) {
      const job = queue.shift();
      if (job === undefined) break;
      // 排队期间闸或模型层关了（2026-12-03 审查 D-04）：这一条丢掉，不问不记；不带正文
      if (!allowed()) {
        deps.log.info?.(
          { projectId: job.input.projectId, requestId: job.input.traceId },
          "排着的时候闸或模型层关了，这一条没有问模型层",
        );
        continue;
      }
      start(job);
    }
  }

  return {
    review(input) {
      try {
        if (stopping) return;
        if (!allowed()) return;
        if (input.hits.length > 0) return;
        if (codepoints(input.text) > deps.tuning.reviewMaxCodepoints) return;
        if (!hasTrigger(input.text)) return;
        const job: Job = { input, controller: new AbortController(), timedOut: false };
        if (active.size < deps.tuning.maxInFlight) {
          start(job);
        } else if (queue.length < deps.tuning.maxQueued) {
          queue.push(job);
        } else {
          const at = deps.now().getTime();
          if (at - lastDropWarn >= deps.tuning.dropWarnMs) {
            lastDropWarn = at;
            // 不带正文：只有工程编号、请求号、此刻在途和排队的数。
            deps.log.warn(
              {
                projectId: input.projectId,
                requestId: input.traceId,
                inFlight: active.size,
                queued: queue.length,
              },
              "问模型层的队排满了，这一条没有问",
            );
          }
        }
      } catch (err: unknown) {
        // 回调抛错不该让发消息的请求受影响（同 onMerged 的口径）。
        deps.log.error({ err }, "事后问模型层的那一声没有叫成");
      }
    },
    async whenIdle() {
      // 等的时候可能又有新的进来：等到真的空了为止。
      for (;;) {
        const current = [...active];
        if (current.length === 0) return;
        await Promise.all(current);
      }
    },
    async shutdown() {
      stopping = true;
      if (queue.length > 0) {
        deps.log.info?.({ dropped: queue.length }, "平台正在关停，排着的这几条没有问模型层");
        queue.length = 0;
      }
      const pending = [...jobs.values()];
      for (const job of pending) job.controller.abort();
      if (pending.length === 0) return;
      // 等待用的定时器也登记：到点或它们都收手了，两头都把它清掉，关停后定时器队列是空的。
      await new Promise<void>((resolve) => {
        let handle: TimerHandle | undefined;
        const done = (): void => {
          if (handle !== undefined) deps.timers.clear(handle);
          resolve();
        };
        handle = deps.timers.set(done, deps.tuning.shutdownWaitMs);
        void Promise.all(active).then(done, done);
      });
    },
    state: () => ({ inFlight: active.size, queued: queue.length, stopping, lastUnanswered }),
  };
}
