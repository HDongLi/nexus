import type { Db } from "@nexus/db";
import type { GitRunner } from "@nexus/projects";
import { createGitRunner } from "@nexus/projects";
import type { AssistantConfig } from "@nexus/sessions";
import { mkdtemp, rm, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import type { TestApp } from "./kit.ts";
import { git as userGit } from "./projects.ts";
import { FAKE_ASSISTANT, projectFor, sessionsEvents } from "./sessions.ts";

/**
 * 沙盒集成测试的公用件（规格 A-44…A-59）：工程的种法、四条路由的打包、现场 git 的小抄、
 * 失败桩（第 k 条命令失败、只让一个沙盒坏）。只有集成测试和量测（*.integration.test.ts、*.perf.test.ts）会 import 它。
 */

export interface Harness {
  db: Db;
  app: TestApp;
  root: string;
}

export function createHarness(db: Db, app: TestApp, root: string): Harness {
  return { db, app, root };
}

/** 测试自己用的 git：在沙盒工作树里提交、在临时克隆里推进 main、读裸仓的引用。 */
export function git(args: string[], cwd?: string): Promise<string> {
  return userGit(args, cwd);
}

/** 平台提交用固定身份；测试自己的提交走这两条 -c（互不沾染）。 */
export const TEST_IDENTITY = ["-c", "user.name=tester", "-c", "user.email=tester@localhost"];

/** 等一个条件成立；超时把摊开的事件当证据抛出来。 */
export async function until(
  db: Db,
  what: string,
  probe: () => Promise<boolean>,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    if (await probe()) return;
    if (performance.now() > deadline) {
      throw new Error(
        `等不到「${what}」；最近的事件：${JSON.stringify(await sessionsEvents(db)).slice(-500)}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
}

/** 互相认识的 git 之间换目标用：把真 git 换成失败桩、数调用数的桩，再换回来。 */
export function mutableGit(): { runner: GitRunner; set(next: GitRunner): void } {
  let target: GitRunner = createGitRunner();
  return {
    runner: {
      async run(args, cwd) {
        return target.run(args, cwd);
      },
    },
    set(next) {
      target = next;
    },
  };
}

/** 第 n 条命令起不跑、直接失败的桩；之前的照常跑真 git（A-55 的 k 取遍）。 */
export function failingAtGit(failAt: number, inner: GitRunner): GitRunner {
  let calls = 0;
  return {
    async run(args, cwd) {
      calls += 1;
      if (calls === failAt) {
        throw new Error(`桩：第 ${String(failAt)} 条命令故意失败：git ${args.join(" ")}`);
      }
      return inner.run(args, cwd);
    },
  };
}

/**
 * 把跑过的每条 git 命令的参数抄进 record 再照常跑真 git（2026-11-29 补，审查 D-05）：
 * 合入落锤的 CAS（update-ref 带期望旧值）与反向拨回（带期望新值）在这里按参数钉住——
 * 只数命令条数的桩打不出「去掉第三个参数」这类改坏。
 */
export function recordingGit(record: string[][], inner: GitRunner): GitRunner {
  return {
    async run(args, cwd) {
      record.push([...args]);
      return inner.run(args, cwd);
    },
  };
}

/** 只让一个沙盒的 git 坏的桩（A-47 的 unknown 隔离）：按分支名和工作目录认。 */
export function failingForSandboxGit(
  branch: string,
  worktreeDir: string,
  inner: GitRunner,
): GitRunner {
  const norm = worktreeDir.split("\\").join("/");
  return {
    async run(args, cwd) {
      const touches =
        args.some((arg) => arg.includes(branch)) ||
        (cwd !== undefined && cwd.split("\\").join("/").startsWith(norm));
      if (touches) throw new Error("桩：这个沙盒的 git 坏了");
      return inner.run(args, cwd);
    },
  };
}

/** 长回合的假助手（A-49 的在忙、A-57 的强杀对象）。 */
export const SLOW_ASSISTANTS: readonly AssistantConfig[] = [
  {
    id: "slow",
    name: "长回合助手",
    command: [process.execPath, FAKE_ASSISTANT],
    env: { FAKE_MODE: "long_turn" },
  },
];

export interface Project {
  cookie: string;
  projectId: string;
  slug: string;
}

let projectSeq = 0;

/** 每个用例一个新工程（真 git 裸仓）；任务名彼此不同，避免撞在役不重名的索引。 */
export async function newProject(h: Harness, usernamePrefix = "sbx"): Promise<Project> {
  projectSeq += 1;
  const { cookie, projectId } = await projectFor(
    h.db,
    h.app,
    `${usernamePrefix}-${String(projectSeq)}`,
  );
  const res = await h.app.app.request("/api/v1/projects", {
    headers: { cookie, host: "127.0.0.1:4261" },
  });
  const body = (await res.json()) as { projects: Array<{ id: string; slug: string }> };
  const slug = body.projects.find((row) => row.id === projectId)?.slug ?? "";
  return { cookie, projectId, slug };
}

/** 同一个库里每个用例都要一个没用过的任务名：按调用次序编。 */
export function nextTask(prefix: string): string {
  projectSeq += 1;
  return `${prefix}-${String(projectSeq)}`;
}

export interface FailureBody {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface Reply {
  status: number;
  body: Record<string, unknown>;
  error?: FailureBody | undefined;
}

export async function createSandbox(
  h: Harness,
  project: Project,
  task: string,
  extra: Record<string, unknown> = {},
): Promise<Reply> {
  const res = await h.app.app.request(SESSION_PATH.sandboxesOf(project.projectId), {
    method: "POST",
    headers: { cookie: project.cookie, host: "127.0.0.1:4261", "content-type": "application/json" },
    body: JSON.stringify({ task, ...extra }),
  });
  return toReply(res);
}

export async function listSandboxes(
  h: Harness,
  project: Project,
): Promise<{ sandboxes: SandboxView[]; quota: number }> {
  const res = await h.app.app.request(SESSION_PATH.sandboxesOf(project.projectId), {
    headers: { cookie: project.cookie, host: "127.0.0.1:4261" },
  });
  expect200(res);
  return (await res.json()) as { sandboxes: SandboxView[]; quota: number };
}

export async function mergeSandbox(
  h: Harness,
  project: Project,
  sandboxId: string,
): Promise<Reply> {
  const res = await h.app.app.request(SESSION_PATH.sandboxMerge(project.projectId, sandboxId), {
    method: "POST",
    headers: { cookie: project.cookie, host: "127.0.0.1:4261" },
  });
  return toReply(res);
}

export async function discardSandbox(
  h: Harness,
  project: Project,
  sandboxId: string,
  body: Record<string, unknown> = {},
): Promise<Reply> {
  const res = await h.app.app.request(SESSION_PATH.sandboxDiscard(project.projectId, sandboxId), {
    method: "POST",
    headers: { cookie: project.cookie, host: "127.0.0.1:4261", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return toReply(res);
}

async function toReply(res: Response): Promise<Reply> {
  const text = await res.text();
  const parsed = text === "" ? {} : (JSON.parse(text) as Record<string, unknown>);
  return {
    status: res.status,
    body: parsed,
    error: (parsed as { error?: FailureBody | undefined }).error,
  };
}

function expect200(res: Response): void {
  if (res.status !== 200) throw new Error(`清单没有回 200：${String(res.status)}`);
}

export const SESSION_PATH = {
  sandboxesOf: (projectId: string): string => `/api/v1/projects/${projectId}/sandboxes`,
  sandboxMerge: (projectId: string, sandboxId: string): string =>
    `/api/v1/projects/${projectId}/sandboxes/${sandboxId}/merge`,
  sandboxDiscard: (projectId: string, sandboxId: string): string =>
    `/api/v1/projects/${projectId}/sandboxes/${sandboxId}/discard`,
};

export interface SandboxView {
  id: string;
  task: string;
  branch: string;
  sessionId: string;
  state: string;
  ahead: number | null;
  behind: number | null;
  dirty: boolean;
  baseCommit: string;
  mergeCommit: string | null;
  createdById: string | null;
  createdAt: string;
  mergedAt: string | null;
  lastConflictAt: string | null;
}

/** 从 201/200 的回应里拿沙盒；不是就摊开说清楚。 */
export function sandboxOf(reply: Reply): SandboxView {
  const sandbox = reply.body.sandbox as SandboxView | undefined;
  if (reply.status >= 300 || sandbox === undefined) {
    throw new Error(`回应里没有沙盒：${String(reply.status)} ${JSON.stringify(reply.body)}`);
  }
  return sandbox;
}

/**
 * 在沙盒工作树里提交一笔（测试身份；平台的提交身份只在平台跑的 git 上）。
 * 先落一个新文件再提交——空树的 commit 退出码是 1（nothing to commit），不写文件的提交没有意义。
 */
export async function commitIn(
  dir: string,
  message: string,
  file = `change-${String(Date.now())}-${String(Math.floor(Math.random() * 10000))}.txt`,
): Promise<void> {
  await writeFile(
    join(dir, file),
    `${message}
`,
    "utf8",
  );
  await git([...TEST_IDENTITY, "add", "-A"], dir);
  await git([...TEST_IDENTITY, "commit", "-m", message], dir);
}

export function barePath(h: Harness, projectId: string): string {
  return join(h.root, `${projectId}.git`);
}

export function sandboxDirOf(h: Harness, projectId: string, task: string): string {
  return join(h.root, ".sandboxes", projectId, task);
}

export async function bareMain(h: Harness, projectId: string): Promise<string> {
  const stdout = await git(["rev-parse", "refs/heads/main"], barePath(h, projectId));
  return stdout.trim();
}

/** 停一个会话并等它的代理死透（凭据删行是 finalize 的最后一步，比行的状态硬）。 */
export async function stopSession(h: Harness, project: Project, sessionId: string): Promise<void> {
  const res = await h.app.app.request(
    `/api/v1/projects/${project.projectId}/sessions/${sessionId}/stop`,
    { method: "POST", headers: { cookie: project.cookie, host: "127.0.0.1:4261" } },
  );
  if (res.status !== 200) throw new Error(`停止没有回 200：${String(res.status)}`);
  await until(h.db, "代理进程死透", async () => (await credentialCount(h.db, sessionId)) === 0);
}

/**
 * 删一棵工作树：代理进程还站在目录里当 cwd 时 Windows 报 EBUSY，等到它退了再删。
 * 停会话的路由先把行写成 stopped，进程的真正退出在收尾序列里，这里按「删得掉」为准。
 */
export async function rmWorktree(dir: string): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const gone = await rm(dir, { recursive: true, force: true }).then(
      () => true,
      () => false,
    );
    if (gone) return;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`目录删不掉（进程可能还占着）：${dir}`);
}

export async function dirThere(path: string): Promise<boolean> {
  return readdir(path).then(
    () => true,
    () => false,
  );
}

export async function branchThere(h: Harness, projectId: string, branch: string): Promise<boolean> {
  const stdout = await git(["branch", "--list", branch], barePath(h, projectId));
  return stdout.trim() !== "";
}

/** 推进 main：把裸仓克隆到临时目录、改 README 第一行、提交、推回去（制造冲突的另一半）。 */
export async function moveMainOnLine(h: Harness, project: Project, line: string): Promise<void> {
  const tmp = await mkdtemp(join(tmpdir(), "nexus-main-"));
  try {
    await git(["clone", "-q", barePath(h, project.projectId), "."], tmp);
    await writeFile(join(tmp, "README.md"), `# ${line}\n`, "utf8");
    await git([...TEST_IDENTITY, "add", "-A"], tmp);
    await git([...TEST_IDENTITY, "commit", "-q", "-m", "main 单独往前走"], tmp);
    await git(["push", "-q", "origin", "HEAD:main"], tmp);
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function rawSandboxRow(
  db: Db,
  sandboxId: string,
): Promise<Record<string, unknown> | undefined> {
  const rows = await db.execute(
    sql`select id, merge_commit, merged_at, discarded_at, last_conflict_at from sandboxes where id = ${sandboxId}`,
  );
  return (rows.rows as Array<Record<string, unknown>>)[0];
}

export async function credentialCount(db: Db, sessionId: string): Promise<number> {
  const rows = await db.execute(
    sql`select count(*)::int as n from session_credentials where session_id = ${sessionId}`,
  );
  return (rows.rows as Array<Record<string, unknown>>)[0]?.n as number;
}
