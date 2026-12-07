// Helpers for the deploy spec (2026-11-30, T-0053, sixth slice second wave), for the same reason as
// servers-kit.ts and queue-kit.ts: locators, a push to the project's default branch with the system git,
// the fake server's script file, and what this machine can do. Nothing here decides anything.
//
// 2026-11-30: the symlink checks judge capability, not platform (design 06b「端到端」末尾). The in-repo fake
// server lays real directories down when SERVERS_EXECUTOR=fake: it untars with the system tar, switches
// with a real symlink, and the second switch on replaces the link by a rename. Each is probed once here
// in a temporary directory; a machine that cannot do one of them skips the steps that need it, and the
// skip says why. Linux CI can do all of them; a Windows developer machine with Developer Mode on can
// make a link but cannot rename over one (EPERM).
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, type Locator, type Page } from "@playwright/test";
import { cardOf, readServers, registerServer } from "./servers-kit.ts";

export interface Capability {
  canSymlink: boolean;
  canReplaceLink: boolean;
  hasTar: boolean;
  hasShell: boolean;
}

function canRun(executable: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(executable, args, { timeout: 10_000, windowsHide: true }, (error) => resolve(!error));
  });
}

/**
 * 四样各试一次（同 modules/deploy/testing/fake-files.ts 的探法；这里不许 import 模块包，照抄一份）：
 * 建符号链接（第一次切换要它）、改名盖住已有的链接（第二次及以后的切换要它）、tar、sh 在不在 PATH 上。
 */
async function probe(root: string): Promise<Capability> {
  const base = join(root, "probe");
  await mkdir(base, { recursive: true });
  let canSymlink = false;
  let canReplaceLink = false;
  try {
    await symlink(join(base, "target"), join(base, "link"), "dir");
    canSymlink = true;
    await symlink(join(base, "other"), join(base, "link.next"), "dir");
    await rename(join(base, "link.next"), join(base, "link"));
    canReplaceLink = true;
  } catch {
    // 建不了、或者盖不住（Windows 上没有特权时 EPERM）：都是做不到。
  }
  const [hasTar, hasShell] = await Promise.all([
    canRun("tar", ["--version"]),
    canRun("sh", ["-c", "true"]),
  ]);
  return { canSymlink, canReplaceLink, hasTar, hasShell };
}

const probeRoot = join(tmpdir(), `nexus-e2e-deploy-probe-${String(process.pid)}`);
export const capability: Capability = await probe(probeRoot).catch(() => ({
  canSymlink: false,
  canReplaceLink: false,
  hasTar: false,
  hasShell: false,
}));
await rm(probeRoot, { recursive: true, force: true }).catch(() => undefined);

/** 一次发布走完要：解包（tar）、在目录里跑命令（sh）、第一次切换（建符号链接）。 */
export const canReleaseOnce = capability.hasTar && capability.hasShell && capability.canSymlink;
/** 再发一次、回退、失败后切回：都要把「当前」改名盖到已有的链接上。 */
export const canReleaseAgain = canReleaseOnce && capability.canReplaceLink;
export const SKIP_LINKS = "这台机器做不了真目录那几样（tar、sh、符号链接），假服务器发不成";
export const SKIP_REPLACE =
  "这台机器改名盖不住已有的符号链接（Windows 开发机是这种），第二次切换起不了";

// ---- The project's repository and the fake server's script ----

const dataDir = process.env.E2E_DATA_DIR ?? join(tmpdir(), "nexus-e2e");
/** 裸仓的根：playwright.config.ts 交给后端的 PROJECTS_ROOT（不给就是 <数据目录>/projects，同配置的缺省）。 */
export const projectsRoot = process.env.PROJECTS_ROOT ?? join(dataDir, "projects");
/** 假服务器每次执行命令之前重读的编排文件（apps/api/src/deploy-module.ts）；不存在就是全 ok。 */
export const fakeScriptFile = join(dataDir, "deploy", "fake-script.json");

/** 一份部署声明（设计 06b「部署声明」的例子）：不带构建、不带迁移；extra 并进去改写。 */
export const declaration = (extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ start: "node dist/main.js", port: 8080, healthPath: "/api/health", ...extra });

function git(args: readonly string[], cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["-c", "user.name=e2e", "-c", "user.email=e2e@localhost", ...args],
      { cwd, encoding: "utf8", windowsHide: true, timeout: 60_000 },
      (error, stdout, stderr) => {
        // git 把「nothing to commit」写在标准输出上、标准错误是空的（2026-11-30 端到端实弹）：两头都带上。
        if (error) reject(new Error(`git ${args.join(" ")}：${stderr || stdout || error.message}`));
        else resolve(stdout);
      },
    );
  });
}

/**
 * 把一份文件推上一个工程的默认分支：克隆裸仓（文件协议，不起任何服务）、写文件、提交、推回 main。
 * 回新的提交号。幂等：文件和上一次推的一样时没有东西可提交（nothing to commit），那就只读此刻的提交号。
 */
export async function pushFiles(
  projectId: string,
  files: Record<string, string>,
  message = "端到端推进默认分支",
): Promise<string> {
  const bare = join(projectsRoot, `${projectId}.git`);
  const work = await mkdtemp(join(tmpdir(), "nexus-e2e-deploy-"));
  try {
    await git(["clone", "-q", pathToFileURL(bare).href, "."], work);
    for (const [name, content] of Object.entries(files)) {
      await mkdir(dirname(join(work, name)), { recursive: true });
      await writeFile(join(work, name), content, "utf8");
    }
    await git(["add", "-A"], work);
    await git(["commit", "-q", "-m", message], work).catch((error: unknown) => {
      const said = error instanceof Error ? error.message : "";
      if (!/nothing to commit|nothing added to commit/.test(said)) throw error;
    });
    await git(["push", "-q", "origin", "HEAD:main"], work);
    return (await git(["rev-parse", "HEAD"], work)).trim();
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** 默认分支此刻的提交号（直接问裸仓）。 */
export const headOf = (projectId: string): Promise<string> =>
  git(["--git-dir", join(projectsRoot, `${projectId}.git`), "rev-parse", "refs/heads/main"]).then(
    (out) => out.trim(),
  );

/** 改假服务器的编排（按步骤编排结局的那张表）；给 null 就是删掉文件、回到全 ok。 */
export async function setFakeScript(entries: readonly unknown[] | null): Promise<void> {
  if (entries === null) {
    await rm(fakeScriptFile, { force: true }).catch(() => undefined);
    return;
  }
  await mkdir(dirname(fakeScriptFile), { recursive: true });
  await writeFile(fakeScriptFile, JSON.stringify(entries), "utf8");
}

// ---- Data through the page's own origin ----

export interface DeployProject {
  id: string;
  slug: string;
  displayName: string;
}

/** 管理员建一个工程（接口，同页面建的同一个）。工程建立来就是空的默认分支加一次初始提交。 */
export async function createProject(
  page: Page,
  slug: string,
  displayName: string,
): Promise<DeployProject> {
  const made = await page.request.post("/api/v1/projects", { data: { slug, displayName } });
  expect(made.status()).toBe(201);
  return ((await made.json()) as { project: DeployProject }).project;
}

/**
 * 找一个工程（按 slug），没有才建：重试不重置后端数据，上一次尝试留下的同名工程直接复用。
 * 登记服务器、绑定、发起同理（下面的 ensureServer、ensureBinding、startRelease）。
 */
export async function ensureProject(
  page: Page,
  slug: string,
  displayName: string,
): Promise<DeployProject> {
  const listed = await page.request.get("/api/v1/projects");
  expect(listed.status()).toBe(200);
  const found = ((await listed.json()) as { projects: DeployProject[] }).projects.find(
    (item) => item.slug === slug,
  );
  return found ?? (await createProject(page, slug, displayName));
}

export interface BindingRow {
  id: string;
  projectId: string;
  serverId: string;
  enabled: boolean;
  autoRelease: boolean;
  deployedCommit: string;
  /** 健康响应里自报的版本；空串是没有。 */
  runningVersion: string;
  ahead: boolean;
  health: string;
  lastReleaseId: string;
}

/** 这台上的绑定，接口说的（页面自己的源）。 */
export async function readBindings(page: Page, serverId: string): Promise<BindingRow[]> {
  const response = await page.request.get(`/api/v1/bindings?serverId=${serverId}`);
  expect(response.status()).toBe(200);
  return ((await response.json()) as { bindings: BindingRow[] }).bindings;
}

export interface ReleaseRow {
  id: string;
  projectId: string;
  serverId: string;
  serverName: string;
  status: string;
  trigger: string;
  commit: string;
  step: string;
  reason: string;
  switchedBack: boolean;
  startedAt: string;
}

export async function readReleases(page: Page, query = ""): Promise<ReleaseRow[]> {
  const response = await page.request.get(`/api/v1/releases${query}`);
  expect(response.status()).toBe(200);
  return ((await response.json()) as { releases: ReleaseRow[] }).releases;
}

/**
 * What the API says after a rollback, as one line for an assertion message (2026-11-30, CI #54: the
 * rollback walk read a different commit on the row twice in a row and this step cannot run on the
 * Windows dev machine): every binding's project and deployed commit, and every release's commit,
 * status, trigger and switchedBack — commit prefixes only.
 */
export async function rollbackFacts(page: Page): Promise<string> {
  const response = await page.request.get("/api/v1/bindings");
  expect(response.status()).toBe(200);
  const bindings = ((await response.json()) as { bindings: BindingRow[] }).bindings;
  const releases = await readReleases(page);
  return JSON.stringify({
    deployed: bindings.map((binding) => [binding.projectId, binding.deployedCommit.slice(0, 7)]),
    releases: releases.map((release) => [
      release.commit.slice(0, 7),
      release.status,
      release.trigger,
      release.switchedBack,
    ]),
  });
}

/** 登记一台并配上连接档案和应用根目录（接口，同登记对话框存的那两步）；同名的那台直接复用。 */
export async function ensureServer(page: Page, name: string, host: string): Promise<string> {
  const found = (await readServers(page)).find((server) => server.name === name);
  if (found !== undefined) return found.id;
  const made = await page.request.post("/api/v1/servers", { data: { name } });
  expect(made.status()).toBe(201);
  const { id } = ((await made.json()) as { server: { id: string } }).server;
  const set = await page.request.put(`/api/v1/servers/${id}/settings`, {
    data: { connection: { user: "deploy", host, port: 22 }, appRoot: "/srv/apps" },
  });
  expect(set.status()).toBe(200);
  return id;
}

/** 这个工程在这台上的绑定，没有才绑（已有的回 200 和原来那条，规格 RL-22）。 */
export async function ensureBinding(
  page: Page,
  projectId: string,
  serverId: string,
): Promise<BindingRow> {
  const found = (await readBindings(page, serverId)).find((item) => item.projectId === projectId);
  if (found !== undefined) return found;
  const made = await page.request.post("/api/v1/bindings", { data: { projectId, serverId } });
  expect([200, 201]).toContain(made.status());
  return ((await made.json()) as { binding: BindingRow }).binding;
}

/** 发起一次发布（接口，同页面点两下发的那一个请求），返回落库的在途发布记录。 */
export async function startRelease(page: Page, bindingId: string): Promise<ReleaseRow> {
  const made = await page.request.post(`/api/v1/bindings/${bindingId}/releases`);
  expect(made.status()).toBe(202);
  return ((await made.json()) as { release: ReleaseRow }).release;
}

/**
 * 等单条发布进入终态并返回最终记录（2026-12-07 CI #128 修复）：只轮询本条发布，不扫全平台在途清单，
 * 避免与并发或先行的 deploy.spec.ts 挂起用例（inFlightPreflight 留下 2 条 running 发布）串台。
 */
export async function waitRelease(
  page: Page,
  releaseId: string,
  expectedStatus?: "succeeded" | "failed" | "interrupted",
): Promise<ReleaseRow> {
  let latest: ReleaseRow | undefined;
  await expect
    .poll(
      async () => {
        const res = await page.request.get(`/api/v1/releases/${releaseId}`);
        expect(res.status()).toBe(200);
        latest = ((await res.json()) as { release: ReleaseRow }).release;
        return latest.status;
      },
      { timeout: 120_000, intervals: [1000] },
    )
    .not.toBe("running");
  if (latest === undefined) throw new Error(`发布记录 ${releaseId} 未返回`);
  if (expectedStatus !== undefined) {
    expect(latest.status, `发布 ${releaseId} 终态不符：${latest.reason}`).toBe(expectedStatus);
  }
  return latest;
}

/** 等到全平台没有在途的发布（仅限 deploy.spec.ts 串行链前置清场；并发与后续项目用例用 waitRelease）。 */
export async function waitSettled(page: Page): Promise<void> {
  await expect
    .poll(async () => (await readReleases(page, "?status=running")).length, {
      timeout: 120_000,
      intervals: [1000],
    })
    .toBe(0);
}

/** 等这台上的头一条绑定被探成某个健康状态（探测一轮 60 秒，给一轮加余量）。 */
export async function waitHealth(page: Page, serverId: string, health: string): Promise<void> {
  await expect
    .poll(async () => (await readBindings(page, serverId))[0]?.health, {
      timeout: 100_000,
      intervals: [2000],
    })
    .toBe(health);
}

// ---- Locators ----

/** 进度区：一条在途的、或刚收场的发布。 */
export const progress = (page: Page): Locator => page.getByRole("region", { name: "发布进度" });
export const history = (page: Page): Locator => page.getByRole("region", { name: "发布历史" });
export const historyRows = (page: Page): Locator =>
  history(page).getByRole("list", { name: "发布记录" }).getByRole("button");
const historyRowOf = (page: Page, needle: string): Locator =>
  historyRows(page).filter({ hasText: needle });

/** 一台服务器卡里绑定的那几行（清单的名是「<服务器>上的工程」），按工程名找一行。 */
export const rowsOf = (page: Page, serverName: string): Locator =>
  page.getByRole("list", { name: `${serverName}上的工程` });
export const rowOf = (page: Page, serverName: string, projectName: string): Locator =>
  rowsOf(page, serverName).getByRole("listitem").filter({ hasText: projectName });

export const confirmCard = (row: Locator, mode: "发布" | "回退"): Locator =>
  row.getByRole("region", { name: `${mode}确认` });

/** 管理员把工程加进这台：卡上的按钮、对话框里选工程、加进去，等到对话框关上。 */
export async function bindProject(
  page: Page,
  serverName: string,
  optionLabel: string,
): Promise<void> {
  await cardOf(page, serverName).getByRole("button", { name: "加工程进这台" }).click();
  const dialog = page.getByRole("dialog", { name: "把工程加进这台" });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("工程", { exact: true }).selectOption({ label: optionLabel });
  await dialog.getByRole("button", { name: "加进这台" }).click();
  await expect(dialog).toBeHidden({ timeout: 15_000 });
}

/** 点第一下：按钮进入确认态、预检卡展开。 */
export async function arm(row: Locator, label: "发布" | "回退"): Promise<void> {
  await row.getByRole("button", { name: label, exact: true }).click();
  await expect(row.getByRole("button", { name: `确认${label}` })).toBeVisible();
  await expect(confirmCard(row, label)).toBeVisible();
}

/** 等预检卡把结果显出来（不再是「正在预检」）。 */
export const preflightShown = (row: Locator, mode: "发布" | "回退"): Promise<void> =>
  expect(confirmCard(row, mode)).not.toContainText("正在预检", { timeout: 20_000 });

/** 点第二下：确认，等到 202 回来（卡收起、进度区出现）。 */
export async function confirm(page: Page, row: Locator, label: "发布" | "回退"): Promise<void> {
  await row.getByRole("button", { name: `确认${label}` }).click();
  await expect(confirmCard(row, label)).toHaveCount(0, { timeout: 20_000 });
  await expect(progress(page)).toBeVisible({ timeout: 15_000 });
}

/** 发布记录清单里带着这几个字的那一行，等到它是某个状态。 */
export function expectHistoryStatus(page: Page, needle: string, label: string): Promise<void> {
  return expect(historyRowOf(page, needle).filter({ hasText: label })).toBeVisible({
    timeout: 90_000,
  });
}

/** 登记服务器并登记带应用根目录的连接档案（发布要有它，设计 06b「预检」第 3 行），再验证连接通。 */
export async function registerDeployable(
  page: Page,
  name: string,
  host: string,
  appRoot = "/srv/apps",
): Promise<void> {
  await registerServer(page, { name, user: "deploy", host, port: "22", appRoot });
  const card = cardOf(page, name);
  await card.getByRole("button", { name: "验证连接" }).click();
  await expect(card.getByText("连得上", { exact: true })).toBeVisible({ timeout: 15_000 });
}

export { historyRowOf };
