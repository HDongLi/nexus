import { randomUUID } from "node:crypto";
import { mkdir, readdir, rm } from "node:fs/promises";
import { Agent as HttpAgent, request as httpRequest } from "node:http";
import { join } from "node:path";
import type { PreviewDeclaration } from "./declaration.ts";
import { buildPreviewEnv, createRotatingLogWriter } from "./process.ts";
import type { PreviewPhase } from "./schemas.ts";
import type { HealthProbe, PreviewLaunchedProcess, PreviewRelayContext } from "./shared.ts";

/**
 * 预览异步启动管线与本机健康探活器（PR-06、PR-07、PR-10，设计 D2，2026-12-07）。
 * 顺序：只读 git archive 抽码 → 可选构建 → 白名单环境拉起子进程 → 每 500ms 探活直至就绪。
 */

const PROBE_SINGLE_TIMEOUT_MS = 2_000;

/** 缺省本机回环健康探活器：GET http://127.0.0.1:<port><healthPath>，2xx 算就绪。 */
export function createDefaultHealthProbe(): HealthProbe {
  return ({ port, healthPath, signal }) =>
    new Promise<boolean>((resolve) => {
      if (signal.aborted) {
        resolve(false);
        return;
      }
      let settled = false;
      // 显式传入独立直连 Agent，100% 绕过 HTTP_PROXY / NODE_USE_ENV_PROXY=1（2026-12-07 审查修复）。
      const agent = new HttpAgent({ keepAlive: false });
      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        agent.destroy();
        resolve(ok);
      };
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port,
          method: "GET",
          path: healthPath,
          headers: { host: `127.0.0.1:${String(port)}` },
          agent,
        },
        (res) => {
          const ok = (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300;
          res.resume();
          finish(ok);
        },
      );
      const onAbort = (): void => {
        req.destroy();
        finish(false);
      };
      const timer = setTimeout(() => {
        req.destroy();
        finish(false);
      }, PROBE_SINGLE_TIMEOUT_MS);
      timer.unref();
      signal.addEventListener("abort", onAbort, { once: true });
      req.once("error", () => finish(false));
      req.end();
    });
}

function waitInterruptible(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    timer.unref();
    signal.addEventListener("abort", finish, { once: true });
  });
}

export interface StartupPipelineInput {
  projectId: string;
  slug: string;
  commit: string;
  port: number;
  declaration: PreviewDeclaration;
  signal: AbortSignal;
  traceId: string | undefined;
  onPhase(phase: PreviewPhase): Promise<void>;
  onProcess(proc: PreviewLaunchedProcess | undefined): void;
  onRunning(runDir: string, proc: PreviewLaunchedProcess): Promise<void>;
  onFailed(phase: PreviewPhase, reason: string, err?: unknown): Promise<void>;
}

/** 清理该工程早前的旧 runs/<runId> 目录，仅保留当前正在跑的一份（设计 D2「运行目录布局」）。 */
export async function pruneOldRuns(
  previewRoot: string,
  projectId: string,
  keepRunId: string,
): Promise<void> {
  const runsRoot = join(previewRoot, projectId, "runs");
  const entries = await readdir(runsRoot).catch(() => [] as string[]);
  for (const name of entries) {
    if (name === keepRunId) continue;
    await rm(join(runsRoot, name), { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * 执行单次预览后台启动管线。若 signal 在中途被停止/关停中止，负责回收进程与临时目录后静默返回，
 * 不覆盖停止方写入的 stopped 状态，也不发 failed 事件。
 */
export async function runStartupPipeline(
  ctx: PreviewRelayContext,
  input: StartupPipelineInput,
): Promise<void> {
  const { deps } = ctx;
  const { projectId, slug, commit, port, declaration, signal } = input;
  const projectDir = join(deps.previewRoot, projectId);
  const runId = randomUUID();
  const runDir = join(projectDir, "runs", runId);
  const dataRoot = join(projectDir, "data");
  const logPath = join(projectDir, "preview.log");
  const banner = createRotatingLogWriter(logPath);

  const cleanupRunDir = () => rm(runDir, { recursive: true, force: true }).catch(() => undefined);

  // 1. 只读抽码（git archive，不含 .git，绝不改动裸仓或沙盒工作树，PR-06）
  try {
    await mkdir(dataRoot, { recursive: true });
    banner.write(`[nexus-preview] 正在拉取目标提交代码（${commit.slice(0, 8)}）\n`);
    await banner.flush();
    await deps.extractWorkspace({
      repoPath: deps.repoPathOf(projectId),
      branch: commit,
      targetDir: runDir,
    });
  } catch (err) {
    await cleanupRunDir();
    if (signal.aborted) return;
    await input.onFailed("extracting", "拉取目标提交代码失败，请稍后重试或查看服务端日志", err);
    return;
  }
  if (signal.aborted) {
    await cleanupRunDir();
    return;
  }

  const env = buildPreviewEnv({ port, slug, dataRoot });

  // 2. 可选构建阶段
  if (declaration.build !== undefined) {
    await input.onPhase("building");
    if (signal.aborted) {
      await cleanupRunDir();
      return;
    }
    banner.write("[nexus-preview] 正在执行预览构建\n");
    await banner.flush();
    let buildProc: PreviewLaunchedProcess;
    try {
      buildProc = await deps.launcher({
        projectId,
        slug,
        command: declaration.build,
        cwd: runDir,
        env,
        logPath,
      });
    } catch (err) {
      await cleanupRunDir();
      if (signal.aborted) return;
      await input.onFailed("building", "无法启动预览构建命令，请检查声明或查看服务端日志", err);
      return;
    }
    input.onProcess(buildProc);

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void buildProc.stop(deps.tuning.stopGraceMs);
    }, deps.tuning.buildTimeoutMs);
    timer.unref();
    const onAbortBuild = (): void => {
      void buildProc.stop(deps.tuning.stopGraceMs);
    };
    signal.addEventListener("abort", onAbortBuild, { once: true });

    const exit = await buildProc.exited;
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbortBuild);
    // 2026-12-12 Linux CI #131：dash 外层先退时须收齐构建进程组全部子孙，再清临时目录与卸句柄。
    if (signal.aborted || timedOut || exit.error !== undefined || exit.code !== 0) {
      await buildProc.stop(deps.tuning.stopGraceMs).catch(() => undefined);
    } else {
      await buildProc.flushLog();
    }
    input.onProcess(undefined);

    if (signal.aborted) {
      await cleanupRunDir();
      return;
    }
    if (timedOut) {
      await cleanupRunDir();
      await input.onFailed("building", "预览构建超时，请检查构建命令或查看预览日志");
      return;
    }
    if (exit.error !== undefined || exit.code !== 0) {
      await cleanupRunDir();
      await input.onFailed("building", "预览构建失败，请查看预览日志", exit.error);
      return;
    }
  }

  // 3. 拉起预览服务进程
  await input.onPhase("booting");
  if (signal.aborted) {
    await cleanupRunDir();
    return;
  }
  banner.write("[nexus-preview] 正在启动预览进程\n");
  await banner.flush();

  let proc: PreviewLaunchedProcess;
  try {
    proc = await deps.launcher({
      projectId,
      slug,
      command: declaration.start,
      cwd: runDir,
      env,
      logPath,
    });
  } catch (err) {
    await cleanupRunDir();
    if (signal.aborted) return;
    await input.onFailed("booting", "预览进程未能启动，请检查声明命令或联系管理员", err);
    return;
  }
  input.onProcess(proc);

  let exitedEarly: { code: number | null; signal: string | null; error?: Error } | undefined;
  void proc.exited.then((result) => {
    exitedEarly = result;
  });

  // 4. 每 500ms 健康探活，直至就绪或超过 readyTimeout
  const readyTimeoutMs =
    declaration.readyTimeoutSeconds !== undefined
      ? declaration.readyTimeoutSeconds * 1000
      : deps.tuning.readyTimeoutMs;
  const deadline = Date.now() + readyTimeoutMs;
  let healthy = false;

  while (!signal.aborted && exitedEarly === undefined) {
    const ok = await Promise.race([
      deps.healthProbe({ port, healthPath: declaration.healthPath, signal }).catch(() => false),
      proc.exited.then(() => false),
    ]);
    if (ok && !signal.aborted && exitedEarly === undefined) {
      healthy = true;
      break;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await Promise.race([
      waitInterruptible(Math.min(deps.tuning.healthPollIntervalMs, remaining), signal),
      proc.exited.then(() => undefined),
    ]);
  }

  if (signal.aborted) {
    await proc.stop(deps.tuning.stopGraceMs);
    await cleanupRunDir();
    return;
  }
  if (!healthy) {
    await proc.stop(deps.tuning.stopGraceMs);
    await deps.portPool.waitUntilBindable?.(port, 1_000);
    await cleanupRunDir();
    const reason =
      exitedEarly !== undefined
        ? "预览进程启动后提前退出，请查看预览日志"
        : "预览进程在限定时间内未通过健康检查，请查看预览日志";
    await input.onFailed("booting", reason, exitedEarly?.error);
    return;
  }

  // 5. 就绪：写库翻 running 并发 started 事件，随后收齐旧运行目录清理（纳入 pipelineDone 防重启竞态，2026-12-10）
  banner.write("[nexus-preview] 预览实例已就绪\n");
  await banner.flush();
  await input.onRunning(runDir, proc);
  await pruneOldRuns(deps.previewRoot, projectId, runId);
}
