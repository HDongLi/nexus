// Helpers for the data jobs spec (design 09 "端到端", spec DJ-81, 2026-12-04 T-0090): this run's stage (a
// project published once to the fake server, so it has a reachable data endpoint), the project's own web
// page, reads through the page's own origin, and the locators. They live in their own file for the same
// reason as project-docs-kit.ts: the 400-line ceiling on the spec; nothing here decides anything.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  expect,
  type APIRequestContext,
  type APIResponse,
  type Locator,
  type Page,
} from "@playwright/test";
import { ACCOUNTS, type Credentials } from "./accounts.ts";
import { declaration, pushFiles } from "./deploy-kit.ts";
import { startProjectSite, underRoot, type ProjectSite } from "./data-jobs-site.ts";

export const MIB = 1024 * 1024;
/** 「工程的网页」挂在页面自己的源下的子路径（vite.config.ts 把它转给 E2E_PROJECT_PORT）。 */
export const SITE_PATH = "/apps/e2e-project/";
/** 端到端里参考工程端口的文件（apps/api/src/data-jobs-module.ts 的 fakeProjectPortFile）：小抄起好服务后写 `{ port }`。 */
const dataDir = (): string => process.env.E2E_DATA_DIR ?? join(tmpdir(), "nexus-e2e");
export const portFile = (): string => join(dataDir(), "data-jobs", "fake-project.json");
/** 端到端里交接目录落真目录的根（同一个文件的 fakeHandoffRoot）：参考工程把服务器上的路径换到它下面。 */
export const handoffRoot = (): string => join(dataDir(), "data-jobs", "fake-handoff");

let currentStage: DataJobsStage | undefined;
/** beforeAll 把这一轮的现场记在这儿，各步来取。 */
export function rememberStage(stage: DataJobsStage): void {
  currentStage = stage;
}
export function stageOf(): DataJobsStage {
  if (currentStage === undefined) throw new Error("beforeAll 没有跑");
  return currentStage;
}
/** afterAll 取走现场（取了就清）。 */
export function takeStage(): DataJobsStage | undefined {
  const stage = currentStage;
  currentStage = undefined;
  return stage;
}

/** 这一轮自己的东西：发成过一次的工程、那台服务器、看不见这个工程的账号、工程的网页。名字都带本轮的时间戳。 */
export interface DataJobsStage {
  projectId: string;
  slug: string;
  displayName: string;
  serverId: string;
  serverName: string;
  outsider: Credentials;
  outsiderId: string;
  site: ProjectSite;
}

interface ProjectRow {
  id: string;
  slug: string;
  displayName: string;
}
interface BindingRow {
  id: string;
  projectId: string;
  deployedCommit: string;
}
interface ReleaseRow {
  id: string;
  status: string;
  reason: string;
}
interface ServerRow {
  id: string;
  name: string;
}

async function readJson<T>(response: APIResponse): Promise<T> {
  return (await response.json()) as T;
}

/** 建这一轮的现场：工程推一份部署声明、登记服务器并配上连接档案、绑上去、发一次（假服务器），再开工程的网页。 */
export async function seedStage(
  request: APIRequestContext,
  stamp: string,
  retry: number,
): Promise<DataJobsStage> {
  const login = await request.post("/api/v1/auth/login", {
    data: { username: ACCOUNTS.main.username, password: ACCOUNTS.main.password },
  });
  expect(login.status()).toBe(200);
  const attempt = String(retry);
  const slug = `e2e-data-${stamp}-${attempt}`;
  const displayName = "数据演示工程";
  // 幂等（重试不重置后端数据）：上一次尝试留下的同名工程直接复用。
  const listed = await request.get("/api/v1/projects");
  expect(listed.status()).toBe(200);
  const projects = await readJson<{ projects: ProjectRow[] }>(listed);
  const existing = projects.projects.find((item) => item.slug === slug);
  let projectId = existing?.id;
  if (projectId === undefined) {
    const made = await request.post("/api/v1/projects", { data: { slug, displayName } });
    expect(made.status()).toBe(201);
    projectId = (await readJson<{ project: ProjectRow }>(made)).project.id;
  }
  await pushFiles(projectId, {
    "nexus.deploy.json": declaration(),
    "README.md": "# 数据演示\n",
  });
  const serverName = `数据演示机 ${stamp}-${attempt}`;
  const servers = await readJson<{ servers: ServerRow[] }>(await request.get("/api/v1/servers"));
  let serverId = servers.servers.find((item) => item.name === serverName)?.id;
  if (serverId === undefined) {
    const made = await request.post("/api/v1/servers", { data: { name: serverName } });
    expect(made.status()).toBe(201);
    serverId = (await readJson<{ server: ServerRow }>(made)).server.id;
    const set = await request.put(`/api/v1/servers/${serverId}/settings`, {
      data: {
        connection: { user: "deploy", host: `10.0.9.${attempt}`, port: 22 },
        appRoot: "/srv/apps",
      },
    });
    expect(set.status()).toBe(200);
  }
  const bindings = await readJson<{ bindings: BindingRow[] }>(
    await request.get(`/api/v1/bindings?serverId=${serverId}`),
  );
  let binding = bindings.bindings.find((item) => item.projectId === projectId);
  if (binding === undefined) {
    const made = await request.post("/api/v1/bindings", { data: { projectId, serverId } });
    expect([200, 201]).toContain(made.status());
    binding = (await readJson<{ binding: BindingRow }>(made)).binding;
  }
  if (binding.deployedCommit === "") await releaseOnce(request, projectId, binding.id);
  const outsider = {
    username: `e2e_data_outsider_${stamp}_${attempt}`,
    password: "outsider-password-1",
  };
  const user = await request.post("/api/v1/users", { data: outsider });
  expect([200, 201]).toContain(user.status());
  const outsiderId = (await readJson<{ account: { id: string } }>(user)).account.id;
  // 工程的网页起在约定好的端口上，端口写进假的交接执行器读的那份文件（没有这个文件它演连不上）。
  const port = Number(process.env.E2E_PROJECT_PORT ?? 0);
  if (!Number.isInteger(port) || port <= 0)
    throw new Error("E2E_PROJECT_PORT 没给：数据页的端到端要从 apps/web 用 node e2e/run.ts 起");
  const site = await startProjectSite({
    port,
    path: SITE_PATH,
    resolvePath: underRoot(handoffRoot()),
  });
  mkdirSync(dirname(portFile()), { recursive: true });
  writeFileSync(portFile(), JSON.stringify({ port }));
  return { projectId, slug, displayName, serverId, serverName, outsider, outsiderId, site };
}

/** 发一次并等到收场；没发成就把发布记录摊在断言的话里（后面的走查全靠这次发成）。 */
async function releaseOnce(
  request: APIRequestContext,
  projectId: string,
  bindingId: string,
): Promise<void> {
  const started = await request.post(`/api/v1/bindings/${bindingId}/releases`);
  expect(started.status()).toBe(202);
  await expect
    .poll(
      async () => {
        const releases = await readJson<{ releases: ReleaseRow[] }>(
          await request.get(`/api/v1/releases?projectId=${projectId}`),
        );
        return releases.releases.filter((item) => item.status === "running").length;
      },
      { timeout: 120_000, intervals: [1000] },
    )
    .toBe(0);
  const after = await readJson<{ bindings: BindingRow[] }>(
    await request.get(`/api/v1/bindings?projectId=${projectId}`),
  );
  const facts = await readJson<{ releases: ReleaseRow[] }>(
    await request.get(`/api/v1/releases?projectId=${projectId}`),
  );
  expect(
    after.bindings.some((item) => item.deployedCommit !== ""),
    `发布没有发成：${JSON.stringify(facts.releases.map((item) => [item.status, item.reason]))}`,
  ).toBe(true);
}

/**
 * 清掉这一轮建的东西：工程（连同绑定）、服务器、账号；关工程的网页、删端口文件。每一步记进注解（note），红的时候看得到停在哪一步。
 * 收尾的这个 request 是 afterAll 自己的一份、没有登录（测试作用域的夹具每个钩子各一份）：先登一次。
 * 工单的记录没有删除的接口（清扫在收场 24 小时后删它们，规格 DJ-57）：工程删了它们还留着，库里不带工程的名字。
 */
export async function clearStage(
  request: APIRequestContext,
  stage: DataJobsStage,
  note: (text: string) => void = () => undefined,
): Promise<void> {
  await stage.site.close();
  note("工程的网页已关");
  rmSync(portFile(), { force: true });
  note("端口文件已删");
  const login = await request.post("/api/v1/auth/login", {
    data: { username: ACCOUNTS.main.username, password: ACCOUNTS.main.password },
  });
  note(`收尾登录：${String(login.status())}`);
  const project = await request.delete(`/api/v1/projects/${stage.projectId}`);
  note(`删工程：${String(project.status())}`);
  const server = await request.delete(`/api/v1/servers/${stage.serverId}`);
  note(`删服务器：${String(server.status())}`);
  const user = await request.delete(`/api/v1/users/${stage.outsiderId}`);
  note(`删账号：${String(user.status())}`);
}

// ---- Locators ----

export const dataUrl = (projectId: string): string => `/projects/${projectId}/data`;
export const siteUrl = (slug: string): string => `${SITE_PATH}?app=${encodeURIComponent(slug)}`;
/** 两块（面板标题就是块名）。 */
export const openPanel = (page: Page): Locator =>
  page.getByRole("region", { name: "在途的数据工单", exact: true });
export const settledPanel = (page: Page): Locator =>
  page.getByRole("region", { name: "最近收场的数据工单", exact: true });
/** 一行工单，按文件名找；两块里一起找（工单从在途挪到已收场不用换定位器）。 */
export const jobRow = (page: Page, filename: string): Locator =>
  page
    .getByRole("list", { name: /在途的数据工单|最近收场的数据工单/ })
    .locator("li")
    .filter({ has: page.getByText(filename, { exact: true }) });

export async function openData(page: Page, projectId: string): Promise<void> {
  await page.goto(dataUrl(projectId));
  await expect(openPanel(page)).toBeVisible({ timeout: 15_000 });
}

/** 工程的网页（页面自己的源下的子路径）：等它出出来。 */
export async function openSite(page: Page, slug: string): Promise<void> {
  await page.goto(siteUrl(slug));
  await expect(page.getByRole("heading", { level: 1, name: "演示工程的网页" })).toBeVisible({
    timeout: 15_000,
  });
}
export const siteFile = (page: Page): Locator => page.getByLabel("要传的文件");
export const siteLog = (page: Page): Locator => page.getByRole("list", { name: "结果" });

// ---- Doing things on the project's page ----

export interface Uploaded {
  name: string;
  bytes: Buffer;
}

/** 整包传一个文件：选文件、点「整包上传」、等网页记下「完成」（收齐了才回，规格 DJ-07）。 */
export async function uploadWhole(page: Page, name: string, bytes: Buffer): Promise<void> {
  await siteFile(page).setInputFiles({ name, mimeType: "application/octet-stream", buffer: bytes });
  await page.getByRole("button", { name: "整包上传", exact: true }).click();
  await expect(siteLog(page)).toContainText("整包上传完成", { timeout: 30_000 });
}

/** 分片传一个文件（网页的第二片故意报错偏移）：等 409、回探、收口三行都记下来。 */
export async function uploadChunked(page: Page, name: string, bytes: Buffer): Promise<void> {
  await siteFile(page).setInputFiles({ name, mimeType: "application/octet-stream", buffer: bytes });
  await page.getByRole("button", { name: "分片上传", exact: true }).click();
  await expect(siteLog(page)).toContainText("偏移报错：409 data_jobs_chunk_offset_mismatch", {
    timeout: 30_000,
  });
  await expect(siteLog(page)).toContainText("回探：已收", { timeout: 30_000 });
  await expect(siteLog(page)).toContainText("分片上传收口", { timeout: 30_000 });
}

/** 请求导出并带业务参数（改网页上那两栏再点）。 */
export async function requestExport(
  page: Page,
  name: string,
  params: Record<string, unknown>,
): Promise<void> {
  await page.getByLabel("导出的文件名").fill(name);
  await page.getByLabel("业务参数").fill(JSON.stringify(params));
  await page.getByRole("button", { name: "请求导出", exact: true }).click();
  await expect(siteLog(page)).toContainText("导出已排队", { timeout: 30_000 });
}

/** 大文件在 Node 这头造：第 i 个字节是 i 除以 256 的余数。 */
export function bigBytes(size: number): Buffer {
  const bytes = Buffer.alloc(size);
  for (let i = 0; i < size; i++) bytes[i] = i & 255;
  return bytes;
}

// ---- Reads through the page's own origin ----

export interface JobRow {
  id: string;
  kind: "ingest" | "export";
  filename: string;
  status: string;
  size: number;
  declaredBytes: number;
  reason: string;
  attempt: number;
  serverName: string;
}

/** 问接口要一个工程的数据工单清单（和页面同一个源：页面自己的源经开发服务器转给后端）。 */
export async function readJobs(page: Page, projectId = stageOf().projectId): Promise<JobRow[]> {
  const response = await page.request.get(`/api/v1/projects/${projectId}/data-jobs`);
  expect(response.status()).toBe(200);
  return (await readJson<{ dataJobs: JobRow[] }>(response)).dataJobs;
}

/** 暂存里那条导入的文件（<数据目录>/data-jobs/jobs/<编号>/<文件名>，模块卡「暂存盘的布局」）：第 5 步之后要把它直接删掉。 */
export function stagedFile(jobId: string, filename: string): string {
  return join(dataDir(), "data-jobs", "jobs", jobId, filename);
}
