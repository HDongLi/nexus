import { fail, requireUser, type AppEnv } from "@nexus/http-kit";
import type { Context } from "hono";
import { createRealTimers, type TimerHandle, type Timers } from "@nexus/timers";
import { projectsErrorCodes } from "./codes.ts";
import { cgiEnv } from "./cgi.ts";
import { createGitBackend, type GitBackendProcess } from "./git-backend.ts";
import { matchGitRequest } from "./git-request.ts";
import {
  ABORTED,
  drainStderr,
  noop,
  pumpBody,
  readCgiHead,
  responseDone,
  type PumpResult,
} from "./git-stream.ts";
import { recordPush } from "./push-report.ts";
import { projectRepoPath } from "./repository.ts";
import {
  createProjectsContext,
  DEFAULT_GIT_LIMITS,
  type Caller,
  type GitLimits,
  type ProjectsServiceDeps,
} from "./shared.ts";

/**
 * Git 端点本体（设计 07「处理函数的次序」「流式与上限」「收进程」，规格 GA-01 到 GA-22，2026-12-02）。
 * 处理函数的次序：形状 → 可见性 → 上限快门 → 起进程 → 灌请求体 → 读 CGI 头 → 流式回 → 收场。
 * 到这里之前已经过了应用层的 Git 闸（调用者和令牌编号在请求上下文里，GA-13：先查凭据再查可见性）。
 *
 * 四种收场——超限、超时、客户端断开、平台自己出错——走同一个 AbortController（规格 GA-18）：
 * 它结束进程（连树收）、停止读请求体、让响应流出错。起进程之后的每一步都在 try 里，平台自己抛错也收得掉。
 *
 * 平台自己回的失败回应不带 `Connection: close`（设计 07 写了带，2026-12-02 集成测试实弹后去掉）：Node 的服务端
 * 一带上它，响应刚写完就销毁连接；请求体还剩没读的字节时（超限、超时多半如此）Windows 上这一关是复位不是关闭，
 * 客户端一个字节的回应都收不到（试了四回，四回都是 ECONNRESET）。不带，客户端收得到 413 和 500，
 * 剩下的字节由 node-server 发完响应后的有界排空（至多 500 毫秒、64 MiB）收掉，再关连接。
 */

export interface GitEndpoint {
  /** 处理函数：`/git` 和 `/git/*` 都交给它；不是四条之一的由它回 404。 */
  handle(c: Context<AppEnv>): Promise<Response>;
  /** 平台关停：中止在途的全部请求（都是本机的子进程），至多等 2 秒。 */
  shutdown(): Promise<void>;
}

const SHUTDOWN_WAIT_MS = 2_000;
const EXIT_WAIT_MS = 2_000;
const MIB = 1024 * 1024;

const NOT_FOUND_MESSAGE = "没有这个仓库";
const GIT_FAILED_MESSAGE = "Git 这一侧失败了。带上请求号找管理员看日志";
const TIMEOUT_MESSAGE = "Git 这边没有在时限内结束。稍后再试；还不行就带上请求号找管理员";
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });

type Exit = { code: number | null; killed: boolean };

/** 四种收场的标记：谁先到以谁为准。 */
interface State {
  exceeded: boolean;
  timedOut: boolean;
  clientGone: boolean;
}

/** 调用者：当前用户加他所属的组，外加令牌编号（推送事件要带，规格 GA-21）。 */
function callerOf(c: Context<AppEnv>): { caller: Caller; tokenId: string } {
  const user = requireUser(c);
  const tokenId = c.get("accessTokenId");
  if (tokenId === undefined) {
    throw new Error(
      "上下文里没有访问令牌的编号：/git 下的请求要经 Git 闸，它没有先跑，或者没有挂上",
    );
  }
  return {
    caller: { id: user.id, isAdmin: user.isAdmin, groupIds: c.get("groupIds") ?? [] },
    tokenId,
  };
}

export function createGitEndpoint(deps: ProjectsServiceDeps): GitEndpoint {
  const ctx = createProjectsContext(deps);
  const backend = deps.backend ?? createGitBackend();
  const limits = deps.gitLimits ?? DEFAULT_GIT_LIMITS;
  const timers: Timers = deps.timers ?? createRealTimers();
  const inflight = new Set<GitBackendProcess>();

  /** 等进程落定，至多 EXIT_WAIT_MS：收进程是异步起的，响应不等它太久；之后它自己会落定。 */
  const exitWithin = (proc: GitBackendProcess): Promise<Exit> =>
    Promise.race([proc.exited, sleep(EXIT_WAIT_MS).then(() => ({ code: null, killed: true }))]);

  function abortedFailure(
    c: Context<AppEnv>,
    state: State,
    info: Record<string, unknown>,
  ): Response {
    if (state.timedOut) {
      deps.log?.warn(info, "Git 这边没有在时限内结束");
      return fail(c, 500, "internal_error", TIMEOUT_MESSAGE);
    }
    // 原因连同请求号和标准错误的尾巴只进日志，响应里没有服务器上的路径和 Git 的原文（规格 GA-20）。
    deps.log?.error(info, "Git 那一侧失败");
    return fail(c, 500, "internal_error", GIT_FAILED_MESSAGE);
  }

  async function handle(c: Context<AppEnv>): Promise<Response> {
    const requestId = c.get("requestId");
    const url = new URL(c.req.url);
    // 1 形状
    const request = matchGitRequest(c.req.method, c.req.path, url.searchParams);
    if (request === undefined) return fail(c, 404, "not_found", NOT_FOUND_MESSAGE);
    // 2 研发编辑权核验（2026-12-10 T-0115 E1-S3）：走 editScope 排除 viewer 生产访问权；无权和不存在同一句 404
    const { caller, tokenId } = callerOf(c);
    const record = await deps.repo.visibleBySlug(deps.db, request.slug, ctx.editScope(caller));
    if (record === undefined) return fail(c, 404, "not_found", NOT_FOUND_MESSAGE);
    // 3 快门：声明就超过上限的，一个字节都不读、不起进程
    const declared = declaredLength(c.req.header("content-length"));
    if (declared !== undefined && declared > limits.maxBodyBytes) return tooLarge(c, limits);

    // 4 起进程
    const isPush = request.kind === "service" && request.service === "git-receive-pack";
    const suffix = request.kind === "info/refs" ? "info/refs" : request.service;
    let proc: GitBackendProcess;
    try {
      proc = await backend.start(["http-backend"], {
        env: cgiEnv({
          root: deps.root,
          repoPath: projectRepoPath(deps.root, record.id),
          relativeRepo: `${record.id}.git`,
          suffix,
          method: c.req.method,
          query: url.search.slice(1),
          headers: {
            contentType: c.req.header("content-type"),
            contentLength: c.req.header("content-length"),
            contentEncoding: c.req.header("content-encoding"),
            gitProtocol: c.req.header("git-protocol"),
          },
          accountId: caller.id,
        }),
      });
    } catch (err) {
      deps.log?.error({ requestId, slug: request.slug, step: "start", err }, "Git 端点起不了进程");
      return fail(c, 500, "internal_error", GIT_FAILED_MESSAGE);
    }

    // 进程起来了：从这里起每一步都在 try 里，平台自己出的任何错都先把进程收掉再交出去（规格 GA-18）。
    inflight.add(proc);
    const state: State = { exceeded: false, timedOut: false, clientGone: false };
    const ac = new AbortController();
    const signal = ac.signal;
    signal.addEventListener("abort", () => proc.kill(), { once: true });
    let timer: TimerHandle | undefined;
    let detach: () => void = noop;
    let stderrTail: Promise<string> = Promise.resolve("");
    /** 失败收场：清定时器、出登记表、结束进程、等它落定。 */
    const cleanup = async (): Promise<{ exit: Exit; stderr: string }> => {
      if (timer !== undefined) timers.clear(timer);
      inflight.delete(proc);
      detach();
      proc.kill();
      const exit = await exitWithin(proc);
      return { exit, stderr: await stderrTail };
    };
    let pumped: PumpResult = { bytes: 0, prefix: new Uint8Array(0), end: "closed" };
    /** 成功收场在响应传完之后，这里不再收进程（进程已经退了）；推送且退出码 0 就记事件。 */
    const finalize = (streamDone: Promise<void>): void => {
      void Promise.all([proc.exited, streamDone])
        .then(async ([exit]) => {
          if (timer !== undefined) timers.clear(timer);
          inflight.delete(proc);
          detach();
          proc.kill();
          if (signal.aborted && !state.clientGone) {
            deps.log?.warn(
              { requestId, slug: request.slug, step: "timeout", exit },
              "Git 请求到了时长上限，响应以断开收场",
            );
          }
          if (!isPush || exit.code !== 0 || exit.killed) return;
          // 发事件在响应之后：推送已经落进裸仓库，写不进去也撤不回，只记错误日志（规格 GA-21、GA-24）。
          await recordPush(ctx, {
            project: record,
            actorId: caller.id,
            tokenId,
            prefix: pumped.prefix,
            traceId: requestId,
          }).catch((err: unknown) => {
            deps.log?.error(
              { requestId, projectId: record.id, step: "push_event", err },
              "推送事件写不进去",
            );
          });
        })
        .catch(noop);
    };

    try {
      // 客户端断开由请求的中止信号识别（node-server 在连接断开时中止它）。
      const client = c.req.raw.signal;
      const onClientGone = (): void => {
        state.clientGone = true;
        ac.abort();
      };
      if (client.aborted) onClientGone();
      else client.addEventListener("abort", onClientGone, { once: true });
      detach = () => client.removeEventListener("abort", onClientGone);
      timer = timers.set(() => {
        state.timedOut = true;
        ac.abort();
      }, limits.timeoutMs);
      // 标准错误一直读、只留尾巴：管道满了子进程就卡住。尾巴只进日志，永不回给客户端（规格 GA-20）。
      stderrTail = drainStderr(proc.stderr);

      // 5 灌请求体；6 读 CGI 头——同时走，代码不假设头在请求体之前还是之后到。头先到了，头之后的输出先攒在流的队列里：
      // 真的 http-backend 读完请求体才写正文，攒不到东西；先写后读的桩不这样会卡住（标准输出的管道一满它就不再读标准输入，
      // 2026-12-02 集成测试实弹）。
      const headRead = readCgiHead(proc.stdout, signal);
      pumped = await pumpBody(c.req.raw.body, proc.stdin, {
        signal,
        maxBytes: limits.maxBodyBytes,
        keepPrefix: isPush,
        onExceeded: () => {
          state.exceeded = true;
          ac.abort();
        },
      });
      if (pumped.end === "exceeded") {
        await cleanup();
        return tooLarge(c, limits);
      }
      if (signal.aborted) {
        const { exit, stderr } = await cleanup();
        if (state.clientGone) return gone();
        return abortedFailure(c, state, {
          requestId,
          slug: request.slug,
          step: "body",
          exit,
          stderr,
        });
      }
      // 往标准输入写不进去（failed）多半是 Git 那一侧已经退了：不急着判，看它的头怎么说。
      const head = await headRead;
      if (head === undefined || head.parsed.status < 200 || head.parsed.status >= 300) {
        const status = head?.parsed.status;
        const { exit, stderr } = await cleanup();
        if (state.clientGone) return gone();
        return abortedFailure(c, state, {
          requestId,
          slug: request.slug,
          step: "head",
          status,
          exit,
          stderr,
          ...(pumped.error === undefined ? {} : { stdinError: pumped.error }),
        });
      }
      // 7 流式回：读到一块就回一块（头之后攒下的先在流里）。客户端断开由 cancel 识别；被中止时把流置错，连接以断开收场。
      const { parsed, tail } = head;
      const reader = tail.getReader();
      const done = responseDone();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          if (signal.aborted) {
            controller.error(ABORTED);
            done.finish();
          }
        },
        async pull(controller) {
          const fail = (err: Error): void => {
            controller.error(err);
            done.finish();
          };
          if (signal.aborted) return fail(ABORTED);
          try {
            const chunk = await reader.read();
            if (signal.aborted) return fail(ABORTED);
            if (chunk.done) {
              controller.close();
              done.finish();
              return;
            }
            controller.enqueue(chunk.value);
          } catch (err) {
            fail(err instanceof Error ? err : ABORTED);
          }
        },
        cancel() {
          ac.abort();
          done.finish();
        },
      });
      finalize(done.promise);
      const headers = new Headers({ "Cache-Control": "no-cache" });
      const type = parsed.headers.get("content-type");
      if (type !== null) headers.set("Content-Type", type);
      // 不给 Content-Length：正文以分块传输流式回，http-backend 的标准输出结束，响应就结束。
      return new Response(body, { status: parsed.status, headers });
    } catch (err) {
      ac.abort();
      await cleanup();
      throw err;
    }
  }

  return {
    handle,
    async shutdown() {
      const running = [...inflight];
      for (const proc of running) proc.kill();
      await Promise.race([
        Promise.all(running.map((proc) => proc.exited)),
        sleep(SHUTDOWN_WAIT_MS),
      ]);
    },
  };
}

function declaredLength(value: string | undefined): number | undefined {
  const length = Number(value);
  return Number.isSafeInteger(length) && length >= 0 ? length : undefined;
}

function tooLarge(c: Context<AppEnv>, limits: GitLimits): Response {
  const mib = Math.max(1, Math.round(limits.maxBodyBytes / MIB));
  return fail(c, 413, projectsErrorCodes.gitBodyTooLarge, `单次最多 ${String(mib)} MiB`);
}

/** 客户端已经断开：没有正文可回。499 是 nginx 的惯例「客户端关闭了请求」，日志里看得出来不是平台的错。 */
function gone(): Response {
  return new Response(null, { status: 499 });
}
