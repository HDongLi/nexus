import type { ApiFailure } from "@nexus/api-client";
import type { Outcome } from "./api.ts";
import { explainFailure, type Explanation } from "./failure.ts";
import { uniqueNameCandidates } from "./project-docs-names.ts";
import {
  abandonReason,
  DOC_CHUNK_BYTES,
  joinDocPath,
  nameOf,
  parentOf,
  type CollectedUpload,
  type UploadChoice,
  type UploadItem,
} from "./project-docs.ts";
import type { Failed, UploadTransport } from "./project-docs-upload-transport.ts";

/**
 * 上传队列（设计 10「上传怎么做」「三个选择」「进度」，规格 PD-51、PD-52、PD-55，2026-12-03 T-0092）。
 * 纯逻辑加注入的客户端和定时器：发请求的那一层（UploadTransport，在 project-docs-upload-transport.ts）可以换成假的，单元测试表驱动。
 * 一个页面同一时刻只传一个文件；每个文件：开传 → 按 8 MiB 切片逐片追加 → 收口；开传回冲突的那一行停在「等选择」，盘上不动。
 * 片失败（网络、5xx）退避重试四次；409 回探续传；404（这条上传已经结束）重新开传；重试用尽走放弃（规格 PD-21）。
 */

/** 单片失败的退避：1.5 秒、3 秒、4.5 秒、6 秒各重试一次，四次都败了放弃（规格 PD-51）。 */
export const RETRY_DELAYS_MS: readonly number[] = [1500, 3000, 4500, 6000];
/**
 * 一片之内回探、重新开传，和收口被拒后的重来，各至多三次：再多是别处出了问题（比如两个页签在传同一个文件），
 * 按放弃处理，不无限打转。设计没写上限，实现时定。
 */
const MAX_ROUNDS = 3;
/** 网络断了、重试用尽时行上说的那句（explainFailure 那句「检查网络，稍后重试」对一行传了一半的文件不够）。 */
const GAVE_UP_OFFLINE: Explanation = {
  title: "连不上服务器",
  detail: "重试用尽了，这个文件没有传完。重新拖一次，会从断点接着传。",
};

/** 什么失败值得再试：连不上、5xx、超时、被限流。其余 4xx 是请求本身的事，重试不会变好，立刻交回调用方分支。 */
const retryable = (failure: ApiFailure): boolean =>
  failure.status === 0 || failure.status >= 500 || failure.status === 408 || failure.status === 429;

export interface UploadQueueOptions {
  transport: UploadTransport;
  /** 等多少毫秒。缺省真定时器；测试换成假的。 */
  sleep?: (ms: number) => Promise<void>;
  /** 一片多大。缺省 8 MiB。 */
  chunkBytes?: number;
  /** 退避的间隔。缺省 RETRY_DELAYS_MS。 */
  retryDelaysMs?: readonly number[];
  /** 清单每次变了调一次（React 那头据此重画）。 */
  onChange?: () => void;
  /** 一个文件收场（完成或放弃）时调：页面作废条目区和树的查询（规格 PD-55）。 */
  onSettled?: (item: UploadItem) => void;
  /** 一个文件第一片落定时调一次（规格 PD-23：没收口的文件也列得出来）。 */
  onFirstChunk?: (item: UploadItem) => void;
  /** 哪个请求回了 401：页面把人送回登录。之后队列不再发任何请求。 */
  onSessionExpired?: () => void;
}

export interface UploadQueue {
  /** 此刻的清单（只读；每次变化换新数组）。 */
  readonly items: readonly UploadItem[];
  subscribe(listener: () => void): () => void;
  /** 收进清单并开始传：拖进来就开始传，不用再点「开始」（规格 PD-51）。 */
  add(files: readonly CollectedUpload[]): void;
  /** 等选择的行数。 */
  pendingChoices(): number;
  /** 对一行做选择（规格 PD-52）。 */
  choose(id: string, choice: UploadChoice): Promise<void>;
  /** 对每个等选择的行做同一件事；保留两者时逐行探名字，不并发。 */
  chooseAll(choice: UploadChoice): Promise<void>;
  /** 页面走了：不再发新请求，在途的结果不认。盘上的半截留给下一次续传（规格 PD-22）。 */
  stop(): void;
}

export function createUploadQueue(options: UploadQueueOptions): UploadQueue {
  const transport = options.transport;
  const sleep =
    options.sleep ??
    ((ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)));
  const chunkBytes = options.chunkBytes ?? DOC_CHUNK_BYTES;
  const retryDelays = options.retryDelaysMs ?? RETRY_DELAYS_MS;
  const sources = new Map<string, Blob>();
  const listeners = new Set<() => void>();
  let items: UploadItem[] = [];
  let running = false;
  let stopped = false;
  let counter = 0;

  const emit = (): void => {
    options.onChange?.();
    for (const listener of listeners) listener();
  };
  const patch = (id: string, changes: Partial<UploadItem>): void => {
    items = items.map((item) => (item.id === id ? { ...item, ...changes } : item));
    emit();
  };
  const byId = (id: string): UploadItem | undefined => items.find((item) => item.id === id);

  /** 会话没了：之后不再发任何请求。 */
  const expire = (): void => {
    stopped = true;
    options.onSessionExpired?.();
  };

  /**
   * 一个请求带退避的重试。回 null 是队列停了（页面走了、会话没了），调用方就此收手。
   * 值得再试的失败按 retryDelaysMs 的间隔重试，间隔用尽把最后一次的失败交回去。
   */
  async function request<T>(
    id: string,
    run: () => Promise<Outcome<T>>,
  ): Promise<Outcome<T> | null> {
    for (let attempt = 0; ; attempt++) {
      const outcome = await run();
      if (stopped) return null;
      if (outcome.ok) {
        if (attempt > 0) patch(id, { retry: 0 });
        return outcome;
      }
      if (outcome.failure.code === "auth_required") {
        expire();
        return null;
      }
      if (!retryable(outcome.failure) || attempt >= retryDelays.length) return outcome;
      patch(id, { retry: attempt + 1 });
      await sleep(retryDelays[attempt] ?? 0);
      if (stopped) return null;
    }
  }

  /** 行上标失败。有上传记录就走放弃（规格 PD-21），盘上的字节留着；没有记录（开传就没成）只标页面这一行。 */
  async function giveUp(id: string, uploadId: string, failed: Failed): Promise<void> {
    const item = byId(id);
    if (item === undefined) return;
    const explanation =
      failed.failure.code === "network_error"
        ? GAVE_UP_OFFLINE
        : explainFailure(failed.failure, failed.details);
    patch(id, { status: "failed", failure: explanation, retry: 0 });
    if (uploadId !== "") {
      const abandoned = await transport.fail(uploadId, abandonReason(explanation));
      if (!abandoned.ok && abandoned.failure.code === "auth_required") expire();
    }
    options.onSettled?.(byId(id) ?? item);
  }

  /** 开传：三种结局各归各位。回 null 是这一行已经收场（等选择、失败）或队列停了。 */
  async function begin(
    id: string,
    path: string,
    size: number,
    overwrite: boolean,
  ): Promise<{ uploadId: string; offset: number } | null> {
    const outcome = await request(id, () => transport.begin(path, size, overwrite));
    if (outcome === null) return null;
    if (!outcome.ok) {
      await giveUp(id, "", outcome);
      return null;
    }
    const data = outcome.data;
    if (data.kind === "conflict") {
      // 盘上已有字节且不是同一次上传的断点：不开记录、盘上不动，交给人选（规格 PD-14、PD-24）。
      patch(id, { status: "waiting", existing: data.size, sent: 0 });
      return null;
    }
    patch(id, { sent: data.offset, existing: 0 });
    return { uploadId: data.upload.id, offset: data.offset };
  }

  /** 传一个文件，从开传到收口。 */
  async function runOne(id: string): Promise<void> {
    const item = byId(id);
    const source = sources.get(id);
    if (item === undefined || source === undefined) return;
    patch(id, { status: "uploading", sent: 0, existing: 0, failure: null, note: "", retry: 0 });
    let uploadId = "";
    let offset = 0;
    // 覆盖只在第一片截断：落定一片之前一直是真（中途重新开传也要带着），落定之后清掉。
    let replace = item.overwrite;
    // 续传接上的恰好是全部字节：直接收口。0 字节的文件照常发一片空的（设计 10「一片怎么落盘」的空文件）。
    let phase: "begin" | "chunks" | "finish" = "begin";
    // 这一轮落定过至少一片：第一片落定报一次（规格 PD-23），零字节文件的那一片空的也算。
    let landed = false;
    let probes = 0;
    let restarts = 0;
    let finishes = 0;
    while (!stopped) {
      switch (phase) {
        case "begin": {
          const begun = await begin(id, item.path, item.size, replace);
          if (begun === null) return;
          ({ uploadId, offset } = begun);
          phase = item.size > 0 && offset >= item.size ? "finish" : "chunks";
          continue;
        }
        case "chunks": {
          if (landed && offset >= item.size) {
            phase = "finish";
            continue;
          }
          const end = Math.min(offset + chunkBytes, item.size);
          const outcome = await request(id, () =>
            transport.append(uploadId, offset, source.slice(offset, end), replace && offset === 0),
          );
          if (outcome === null) return;
          if (outcome.ok) {
            replace = false;
            offset = outcome.data.size;
            patch(id, { sent: offset, overwrite: false });
            if (!landed) {
              landed = true;
              options.onFirstChunk?.(byId(id) ?? item);
            }
            continue;
          }
          if (outcome.failure.code === "project_docs_offset_mismatch") {
            // 盘上字节数和页面记的偏移对不上（多半是别的页签也在传）：回探，从盘上的字节数接着传（规格 PD-16）。
            probes += 1;
            if (probes > MAX_ROUNDS) {
              await giveUp(id, uploadId, outcome);
              return;
            }
            const probed = await request(id, () => transport.probe(item.path));
            if (probed === null) return;
            if (!probed.ok) {
              await giveUp(id, uploadId, probed);
              return;
            }
            offset = probed.data.size;
            patch(id, { sent: offset });
            continue;
          }
          if (outcome.failure.code === "project_docs_not_found") {
            // 这条上传已经结束（被取代、清扫、放弃）：重新开传，多半按 PD-14 续传（设计 10 裁决 2）。
            restarts += 1;
            if (restarts > MAX_ROUNDS) {
              await giveUp(id, uploadId, outcome);
              return;
            }
            phase = "begin";
            continue;
          }
          await giveUp(id, uploadId, outcome);
          return;
        }
        case "finish": {
          const finished = await request(id, () => transport.finish(uploadId));
          if (finished === null) return;
          if (finished.ok) {
            patch(id, { status: "done", sent: item.size, retry: 0 });
            sources.delete(id);
            options.onSettled?.(byId(id) ?? item);
            return;
          }
          // 收口被拒：409 是盘上字节数和申报长度不等（记录已置失败），404 是盘上没有这个文件或记录不在了。
          // 两种都重新开传（多半续传）、补传、再收口（设计 10「失败翻译」的 size_mismatch 一行）；重试用尽按放弃。
          finishes += 1;
          if (finishes > MAX_ROUNDS) {
            await giveUp(id, uploadId, finished);
            return;
          }
          phase = "begin";
          continue;
        }
      }
    }
  }

  async function pump(): Promise<void> {
    if (running) return;
    running = true;
    try {
      for (;;) {
        if (stopped) return;
        const next = items.find((item) => item.status === "queued");
        if (next === undefined) return;
        await runOne(next.id);
      }
    } finally {
      running = false;
    }
  }

  const queue: UploadQueue = {
    get items(): readonly UploadItem[] {
      return items;
    },
    subscribe(listener): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    add(files): void {
      if (stopped || files.length === 0) return;
      const fresh = files.map<UploadItem>((file) => {
        counter += 1;
        const id = `upload-${String(counter)}`;
        sources.set(id, file.source);
        return {
          id,
          path: file.path,
          size: file.size,
          sent: 0,
          status: "queued",
          existing: 0,
          overwrite: false,
          probing: false,
          retry: 0,
          failure: null,
          note: "",
        };
      });
      items = [...items, ...fresh];
      emit();
      void pump();
    },
    pendingChoices(): number {
      return items.filter((item) => item.status === "waiting").length;
    },
    async choose(id, choice): Promise<void> {
      const item = byId(id);
      // 探名字的那一会儿不受理别的选择（2026-12-04 独立审查 D-02）：以前这期间点「跳过」行上标了跳过，
      // 探测回来却照样把这一行改成新名字传上去。
      if (item === undefined || item.status !== "waiting" || item.probing || stopped) return;
      if (choice === "skip") {
        patch(id, { status: "skipped", note: "", failure: null });
        return;
      }
      if (choice === "overwrite") {
        // 带覆盖旗重新开传，第一片截断，传完盘上是纯的新内容（规格 PD-17、PD-52）。
        patch(id, { status: "queued", overwrite: true, failure: null, note: "" });
        void pump();
        return;
      }
      // 保留两者：按 PD-09 的样子逐个探测找一个不撞名的名字（串行、不并发），探测回 0 就是空名，
      // 改用它从头传，原文件不动（规格 PD-52）。文件夹占着的名字也算占着：探测回「路径不对」就是它。
      // 行上标着在找空名字（页面据此灰掉三个按钮）；每次探测前后都看这一行还是不是等选择，不是就收手。
      const stillWaiting = (): boolean => byId(id)?.status === "waiting";
      patch(id, { probing: true });
      try {
        const dir = parentOf(item.path);
        for (const candidate of uniqueNameCandidates(nameOf(item.path))) {
          if (stopped || !stillWaiting()) return;
          const target = joinDocPath(dir, candidate);
          const probed = await request(id, () => transport.probe(target));
          if (probed === null || stopped || !stillWaiting()) return;
          if (!probed.ok) {
            if (probed.failure.code === "project_docs_path_invalid") continue;
            patch(id, { failure: explainFailure(probed.failure, probed.details) });
            return;
          }
          if (probed.data.size === 0) {
            patch(id, { path: target, status: "queued", failure: null, note: "" });
            void pump();
            return;
          }
        }
        // 999 个都占着：这一行留在待选（规格 PD-52）。
        patch(id, { note: "从 1 到 999 的名字都占着了。换个名字再拖进来，或者选覆盖、跳过。" });
      } finally {
        patch(id, { probing: false });
      }
    },
    async chooseAll(choice): Promise<void> {
      const waiting = items.filter((item) => item.status === "waiting").map((item) => item.id);
      for (const id of waiting) await queue.choose(id, choice);
    },
    stop(): void {
      stopped = true;
      listeners.clear();
      sources.clear();
    },
  };
  return queue;
}
