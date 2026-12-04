// Helpers for the project docs spec (design 10 "端到端", spec PD-56, 2026-12-03 T-0092): put files straight
// into this run's docs root, make files and a synthetic drop in the browser, read downloads through the
// page's own origin, and the locators. They live in their own file only because of the 400-line ceiling on
// project-docs.spec.ts; nothing here decides anything.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  expect,
  type APIRequestContext,
  type BrowserContext,
  type Locator,
  type Page,
  type Route,
} from "@playwright/test";
import { ACCOUNTS, type Credentials } from "./accounts.ts";
import { shot } from "./shots.ts";
import { watchForMistakes } from "./watch.ts";

export const MIB = 1024 * 1024;
/** 一片 8 MiB（规格 PD-51）：第二片的偏移就是它。 */
export const CHUNK = 8 * MIB;
/** UTF-8 的 BOM（头三个字节），和带它的那个种子文件的名字：第 11 步在页面上改它，核对这三个字节原样留着。 */
export const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
export const BOM_DOC = "带记号的说明.txt";
/** 换行混用的种子文件（CRLF 和 LF 各有）：第 11 步看对话框里说不说保存后会统一（2026-12-04 审查 D-05）。 */
export const MIXED_DOC = "混用.txt";

/** 这一轮的文档根：playwright.config.ts 交给后端的 PROJECT_DOCS_ROOT。手起 Playwright 时是缺省的位置。 */
export function docsRoot(): string {
  const dataDir = process.env.E2E_DATA_DIR;
  return join(dataDir ?? join(tmpdir(), "nexus-e2e"), "project-docs");
}

/** 往这个工程的文档目录里直接放一个文件（绕过页面，和「服务器上已经有了」一个意思）：父目录一并建出来。 */
export function putDoc(projectId: string, relative: string, content: string | Uint8Array): void {
  const target = join(docsRoot(), projectId, ...relative.split("/"));
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

export const docsUrl = (projectId: string): string => `/projects/${projectId}/docs`;
export const detailUrl = (projectId: string): string => `/projects/${projectId}`;

/** 标题旁那一行位置（一块带名字的 div）。 */
export const locationBar = (page: Page): Locator => page.locator('[aria-label="文档目录的位置"]');
/** 整块面板（投放区）。 */
export const panel = (page: Page): Locator => page.getByRole("region", { name: "工程文档" });
/** 条目区的那张清单（目录视图）。 */
export const entryList = (page: Page): Locator =>
  page.getByRole("list", { name: "条目", exact: true });
export const searchList = (page: Page): Locator => page.getByRole("list", { name: "搜索结果" });
export const treeNav = (page: Page): Locator =>
  page.getByRole("navigation", { name: "文件夹的树" });
/** 上传清单：一块带名字的 div。 */
export const uploadList = (page: Page): Locator => page.locator('[aria-label="上传清单"]');
/** 上传清单里路径含这几个字的那一行。 */
export const uploadRow = (page: Page, path: string): Locator =>
  uploadList(page).locator("li").filter({ hasText: path });

/** 目录视图（或搜索结果）里叫这个名字的一行：名字那一格的文本恰好是它。 */
export function entryRow(page: Page, name: string, list: Locator = entryList(page)): Locator {
  return list.locator("li").filter({ has: page.getByText(name, { exact: true }) });
}

export async function openDocs(page: Page, projectId: string): Promise<void> {
  await page.goto(docsUrl(projectId));
  await expect(panel(page)).toBeVisible({ timeout: 15_000 });
}

/** 窄窗口下树收进的那个开关（768 以下才画）。 */
export const treeToggle = (page: Page): Locator =>
  page.getByRole("button", { name: "文件夹", exact: true });

/**
 * 窄窗口（768 像素以下，ADR 0004）：树收进开关、条目折成一列；宽窗口树固定在左边、开关不画（任务卡验收第 9 条）。
 * 截图只在设了 E2E_SHOTS_DIR 时落盘（shots.ts），给人看一眼用；断言不靠截图。
 */
export async function walkthroughNarrow(page: Page, projectId: string): Promise<void> {
  await page.setViewportSize({ width: 600, height: 900 });
  await openDocs(page, projectId);
  await expect(treeToggle(page)).toBeVisible();
  await expect(treeNav(page)).toBeHidden();
  await expect(entryRow(page, "说明.txt")).toBeVisible();
  await expect(entryRow(page, "资料包")).toBeVisible();
  await shot(page, "project-docs-narrow");
  await treeToggle(page).click();
  await expect(treeNav(page)).toBeVisible();
  await expect(treeNav(page).getByRole("button", { name: "资料包", exact: true })).toBeVisible();
  await shot(page, "project-docs-narrow-tree-open");
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(treeToggle(page)).toBeHidden();
  await expect(treeNav(page)).toBeVisible();
  await shot(page, "project-docs-wide");
}

// ---- Making files in the browser and dropping them ----

export interface DroppedFile {
  name: string;
  content: string | Uint8Array;
}

/**
 * 合成的拖放：在浏览器里造一个 DataTransfer，放进几个文件，对着目标派发 drop 事件（规格 PD-50、PD-56）。
 * 合成的事件带不了目录项（只有文件）：拖文件夹那一步经「从电脑上选」的文件选择框走。
 */
export async function dropFiles(target: Locator, files: readonly DroppedFile[]): Promise<void> {
  const specs = files.map((file) => ({
    name: file.name,
    text: typeof file.content === "string" ? file.content : null,
    bytes: typeof file.content === "string" ? null : Array.from(file.content),
  }));
  const dataTransfer = await target.page().evaluateHandle((list) => {
    const dt = new DataTransfer();
    for (const spec of list as { name: string; text: string | null; bytes: number[] | null }[]) {
      const bytes =
        spec.text !== null ? new TextEncoder().encode(spec.text) : new Uint8Array(spec.bytes ?? []);
      dt.items.add(new File([bytes], spec.name, { type: "application/octet-stream" }));
    }
    return dt;
  }, specs);
  await target.dispatchEvent("drop", { dataTransfer });
}

/** 大文件在浏览器里用脚本造（不落盘）：第 i 个字节是 i 除以 256 的余数，Node 这头按同一个式子算期望值。 */
export function bigFileBytes(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = i & 255;
  return bytes;
}

export async function dropBigFile(target: Locator, name: string, size: number): Promise<void> {
  const dataTransfer = await target.page().evaluateHandle(
    ([fileName, length]) => {
      const bytes = new Uint8Array(length);
      for (let i = 0; i < length; i++) bytes[i] = i & 255;
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], fileName, { type: "application/octet-stream" }));
      return dt;
    },
    [name, size] as const,
  );
  await target.dispatchEvent("drop", { dataTransfer });
}

// ---- Reads through the page's own origin ----

export interface EntryRow {
  path: string;
  name: string;
  kind: "directory" | "file";
  size: number;
  modifiedAt: string;
  mimeType: string;
  hasChildren: boolean;
}

/** 问接口要一个目录的条目（和页面同一个源：页面自己的源经开发服务器转给后端）。 */
export async function listEntries(page: Page, projectId: string, path = ""): Promise<EntryRow[]> {
  const response = await page.request.get(
    `/api/v1/projects/${projectId}/docs/entries?path=${encodeURIComponent(path)}`,
  );
  expect(response.status()).toBe(200);
  return ((await response.json()) as { entries: EntryRow[] }).entries;
}

/** 经下载路由读一个文件的字节（同一个源、同一条路由，页面上的「下载」指的就是它）。 */
export async function readDoc(page: Page, projectId: string, path: string): Promise<Buffer> {
  const response = await page.request.get(
    `/api/v1/projects/${projectId}/docs/download?path=${encodeURIComponent(path)}`,
  );
  expect(response.status()).toBe(200);
  return Buffer.from(await response.body());
}

/** 探测（规格 PD-12 的那条路由）：这个路径上盘上已有的字节数。 */
export async function probeDoc(page: Page, projectId: string, path: string): Promise<number> {
  const response = await page.request.get(
    `/api/v1/projects/${projectId}/docs/uploads?path=${encodeURIComponent(path)}`,
  );
  expect(response.status()).toBe(200);
  return ((await response.json()) as { size: number }).size;
}

/**
 * 第 6 步的全过程（规格 PD-22，设计 10「端到端」第 6 步）：拖一个 20 MiB 的文件，第二片的请求用 page.route 扣住不发，
 * 关掉页面；同一个浏览器上下文开一个新页面再拖它：之后的片请求里没有 offset=0，第一个偏移就是盘上此刻的字节数
 * （第二片可能一个字节都没落，也可能落了一部分——关页面时浏览器掐断在途的请求，服务器落多少算多少，规格 PD-16；
 * 2026-12-03 实弹：扣住的那片漏过去 851,021 字节），之后每片正好 8 MiB，传完下载下来和原文件逐字节相同。
 * page 要已经登录、打开着文档页。
 */
export async function resumeAfterClosing(
  page: Page,
  context: BrowserContext,
  projectId: string,
): Promise<void> {
  const size = 20 * 1024 * 1024;
  const name = "大文件.bin";
  const clean = watchForMistakes(page);
  const held: Route[] = [];
  await page.route("**/docs/uploads/*/chunks?*", (route) => {
    if (
      route
        .request()
        .url()
        .includes(`offset=${String(CHUNK)}`)
    )
      held.push(route);
    else void route.continue();
  });
  await dropBigFile(panel(page), name, size);
  await expect.poll(() => held.length, { timeout: 60_000 }).toBe(1);
  await expect(uploadRow(page, name)).toContainText("已传 40%");
  await page.close();
  for (const route of held) await route.abort().catch(() => undefined);
  clean();

  // 同一个浏览器上下文（cookie 还在）开一个新页面，记下之后每一片请求的偏移。
  const again = await context.newPage();
  const cleanAgain = watchForMistakes(again);
  try {
    const offsets: string[] = [];
    // 每一片浏览器带上的长度：网络那一层才看得到（Playwright 的 headers() 里没有，allHeaders() 里有）。
    const lengths: Array<readonly [offset: string, contentLength: string | undefined]> = [];
    again.on("request", (request) => {
      const match = /\/chunks\?offset=(\d+)/.exec(request.url());
      const offset = match?.[1];
      if (offset === undefined) return;
      offsets.push(offset);
      void request.allHeaders().then((headers) => {
        lengths.push([offset, headers["content-length"]]);
      });
    });
    // 断点就是盘上此刻的字节数，不预设数。
    // 但关页面后服务端还在收尾在途分片的正文（2026-12-04 CI #121 偶发实弹：探完之后盘上又多落了
    // 320406/190464 字节，续传第一片的偏移按真实字节数走、比这份快照大）——先探到稳定
    // （隔 250ms 两次一致）再定快照；产品行为没错，错的是测试拿了张还在变的快照。
    let landed = await probeDoc(again, projectId, name);
    for (let attempt = 0; attempt < 20; attempt++) {
      await again.waitForTimeout(250);
      const next = await probeDoc(again, projectId, name);
      if (next === landed) break;
      landed = next;
    }
    expect(landed).toBeGreaterThanOrEqual(CHUNK);
    expect(landed).toBeLessThan(size);
    await openDocs(again, projectId);
    await dropBigFile(panel(again), name, size);
    await expect(uploadRow(again, name)).toContainText("完成", { timeout: 120_000 });
    expect(offsets).not.toContain("0");
    expect(offsets[0]).toBe(String(landed));
    for (let index = 1; index < offsets.length; index++)
      expect(Number(offsets[index]) - Number(offsets[index - 1])).toBe(CHUNK);
    expect(await readDoc(again, projectId, name)).toEqual(Buffer.from(bigFileBytes(size)));
    // 每一片都带着自己的长度（等于这一片的字节数），不是分块传输（设计 10「复核之后」N-1；2026-12-04 审查 D-04）。
    await expect.poll(() => lengths.length).toBe(offsets.length);
    for (const [offset, contentLength] of lengths)
      expect(contentLength).toBe(String(Math.min(CHUNK, size - Number(offset))));
  } finally {
    cleanAgain();
    await again.close();
  }
}

/** 默认分支此刻的提交号（工程详情给的那一个）：文档页的走查不该动它（规格 PD-10）。 */
export async function headCommit(page: Page, projectId: string): Promise<string> {
  const response = await page.request.get(`/api/v1/projects/${projectId}`);
  expect(response.status()).toBe(200);
  return ((await response.json()) as { project: { head: { commitId: string } } }).project.head
    .commitId;
}

/** 这个工程的发布记录（规格 PD-10：文档页的走查不该引发发布）。 */
export async function releasesOf(page: Page, projectId: string): Promise<unknown[]> {
  const response = await page.request.get(`/api/v1/releases?projectId=${projectId}`);
  expect(response.status()).toBe(200);
  return ((await response.json()) as { releases: unknown[] }).releases;
}

/** 把 navigator.clipboard.writeText 换成记值的桩：验交出去的值（规格 PD-04）。 */
export async function stubClipboard(page: Page): Promise<void> {
  await page.evaluate(() => {
    const store = window as unknown as { __copied: string[] };
    store.__copied = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string): Promise<void> => {
          store.__copied.push(text);
        },
      },
    });
  });
}

export async function copiedTexts(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as { __copied: string[] }).__copied);
}

/** 工程详情页抬头的标题（显示名）。 */
export const detailHeading = (page: Page, displayName: string): Locator =>
  page.getByRole("heading", { level: 1, name: displayName });
/** 面包屑那一条。 */
export const pathNav = (page: Page): Locator => page.getByRole("navigation", { name: "路径" });
/** 看和改文本的对话框（标题就是文件名）。 */
export const textDialog = (page: Page, name: string): Locator => page.getByRole("dialog", { name });

// ---- The spec's own project, account and folder to upload ----

let currentStage: DocsStage | undefined;
/** beforeAll 把这一轮的现场记在这儿，各步来取。 */
export function rememberStage(stage: DocsStage): void {
  currentStage = stage;
}
export function stageOf(): DocsStage {
  if (currentStage === undefined) throw new Error("beforeAll 没有跑");
  return currentStage;
}
/** afterAll 取走现场（取了就清）。 */
export function takeStage(): DocsStage | undefined {
  const stage = currentStage;
  currentStage = undefined;
  return stage;
}

/** 这一轮自己的东西：工程、三层深的文件夹、看不见这个工程的账号。名字都带本轮的时间戳（重试的那一轮用自己的）。 */
export interface DocsStage {
  projectId: string;
  slug: string;
  displayName: string;
  /** 第 4 步那个三层深的文件夹的名字（选文件夹的输入框给的相对路径以它起头）。 */
  pack: string;
  /** 造那个文件夹的临时目录；收尾删掉。 */
  pickDir: string;
  outsider: Credentials;
  outsiderId: string;
}

/**
 * 建这一轮自己的工程和一个看不见它的账号，往文档根里放第 1、5、7、8、9、11 步要的文件，在临时目录里造第 4 步的文件夹。
 * 建工程的接口要登录：主账号在这个接口上下文里登一次（只带那两个字段）。
 */
export async function seedDocsStage(request: APIRequestContext, stamp: string): Promise<DocsStage> {
  const login = await request.post("/api/v1/auth/login", {
    data: { username: ACCOUNTS.main.username, password: ACCOUNTS.main.password },
  });
  expect(login.status()).toBe(200);
  const slug = `e2e-docs-${stamp}`;
  const displayName = "文档演示工程";
  const made = await request.post("/api/v1/projects", { data: { slug, displayName } });
  expect(made.status()).toBe(201);
  const projectId = ((await made.json()) as { project: { id: string } }).project.id;
  // 真接口建一个只属于这条走查的账号，不用公共的「另一个账号」：理由见 accounts.ts。
  const outsider = { username: `e2e_docs_outsider_${stamp}`, password: "outsider-password-1" };
  const user = await request.post("/api/v1/users", { data: outsider });
  expect(user.status()).toBe(201);
  const outsiderId = ((await user.json()) as { account: { id: string } }).account.id;
  // 换行一律 CRLF 的文本（规格 PD-35 换行原样）：第 11 步在页面上改它，核对写回的仍是 CRLF。
  putDoc(projectId, "已有的说明.txt", "服务器上早就有的说明\r\n第二行\r\n");
  putDoc(projectId, "资料包/已有乙.bin", new Uint8Array([1, 2, 3]));
  putDoc(projectId, "报.txt", "旧内容旧内容旧内容旧内容");
  putDoc(projectId, "中文名的文件.txt", "下载我");
  putDoc(projectId, "孤.txt", "a");
  putDoc(projectId, "孤儿/孤子.txt", "b");
  putDoc(projectId, "别的.txt", "c");
  // 带 BOM、CRLF 的文本（设计 10 裁决 4：BOM 是正文的第一个字符，原样来回）。
  putDoc(projectId, BOM_DOC, Buffer.concat([UTF8_BOM, Buffer.from("第一行\r\n第二行\r\n")]));
  putDoc(projectId, MIXED_DOC, Buffer.from("甲\r\n乙\n丙\r\n"));
  putDoc(projectId, "外/内/叶子.txt", "leaf");
  const pack = `资料包-${stamp}`;
  const pickDir = mkdtempSync(join(tmpdir(), "nexus-docs-e2e-"));
  const deep = join(pickDir, pack, "外层", "中层", "内层");
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(deep, "最深.txt"), "最深一层");
  writeFileSync(join(pickDir, pack, "外层", "浅.txt"), "浅一层");
  return { projectId, slug, displayName, pack, pickDir, outsider, outsiderId };
}

/** 清掉这一轮建的东西：工程（连同它的文档目录）、账号、临时目录。 */
export async function clearDocsStage(request: APIRequestContext, stage: DocsStage): Promise<void> {
  await request.delete(`/api/v1/projects/${stage.projectId}`);
  await request.delete(`/api/v1/users/${stage.outsiderId}`);
  rmSync(stage.pickDir, { recursive: true, force: true });
}

/** 窄窗口那条用例的全过程：建自己的工程、放两个条目、走一遍、删工程。给 page 已登录。 */
export async function narrowCase(page: Page, stamp: string): Promise<void> {
  const made = await page.request.post("/api/v1/projects", {
    data: { slug: `e2e-docs-narrow-${stamp}`, displayName: "窄窗口演示工程" },
  });
  expect(made.status()).toBe(201);
  const projectId = ((await made.json()) as { project: { id: string } }).project.id;
  putDoc(projectId, "说明.txt", "窄");
  putDoc(projectId, "资料包/年报.pdf", new Uint8Array(2048));
  try {
    await walkthroughNarrow(page, projectId);
  } finally {
    await page.request.delete(`/api/v1/projects/${projectId}`);
  }
}
