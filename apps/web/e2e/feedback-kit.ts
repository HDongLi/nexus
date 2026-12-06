// Helpers for the feedback spec (2026-12-03 T-0094, spec FB-44): the author's account and project, the four user-side
// routes called through the page's own origin the way the production page will (that page is not in this slice), the
// locators, and the one real wait the walkthrough needs (the 60-second rate window, design 11 ruling 6).
import {
  expect,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
  type TestInfo,
} from "@playwright/test";
import { shot } from "./shots.ts";

/** 一条意见，只列用例要看的那几个键（形状以生成的契约为准：十三个键）。 */
export interface FeedbackItem {
  id: string;
  projectId: string;
  createdById: string;
  type: string;
  text: string;
  status: string;
  taskId: string;
  mergeCommit: string;
  posts: { id: string; kind: string; createdById: string | null; text: string; at: string }[];
}

// The whole suite starts from an empty database, but spec files run in parallel: the stamp keeps the names unique even if
// a leftover database from an earlier run is still around. A retried attempt (CI retries once without resetting the
// backend) gets its own account and project.
const stamp = Date.now().toString(36);
const authorName = `e2e_fb_author_${stamp}`;
const authorPassword = "author-password-1";
const projectSlug = `e2e-fb-proj-${stamp}`;
export const projectDisplayName = "意见演示工程";
/** 走查的第二条意见的正文：审查补的三条用例（feedback-fixes.ts）也拿它当对象，所以放在这里。 */
export const TWO = "意见走查二：想要一个深色主题";
/** 只拦清单那一个请求（计数那条是 /api/v1/feedback/counts，不匹配）；route 和 unroute 要同一个正则对象。 */
export const LIST_ROUTE = /\/api\/v1\/feedback(\?.*)?$/;

/** 提交人登录了的那一个浏览器上下文：用户那一侧的四条路由都从它打（带它的 cookie）。 */
let author: BrowserContext | undefined;
let projectId = "";
/** 上一次以提交人的身份写库（提交或留言）的时刻：限频的 60 秒窗口从这里起算（规格 FB-09）。 */
let lastWriteAt = 0;

export const currentProjectId = (): string => projectId;
export const feedbackUrl = (): string => "/feedback";
export const queueUrl = (): string => `/projects/${projectId}/queue`;

/** 这个工程的队列任务（队列规格 Q-01 的形状，只列用例要看的几个键）：只读、不碰仓库。 */
export async function readQueueTasks(
  page: Page,
): Promise<{ id: string; text: string; status: string }[]> {
  const response = await page.request.get(`/api/v1/projects/${projectId}/queue/tasks`);
  expect(response.status()).toBe(200);
  return ((await response.json()) as { tasks: { id: string; text: string; status: string }[] })
    .tasks;
}

/** 造这一轮自己的提交人和工程（设计 11「端到端」）：账号经管理员建；工程由这个账号新建——创建者看得见自己的工程，不用配用户组。 */
export async function ensureAuthor(
  page: Page,
  browser: Browser,
  testInfo: TestInfo,
): Promise<void> {
  const attempt = String(testInfo.retry);
  const username = attempt === "0" ? authorName : `${authorName}_${attempt}`;
  const slug = attempt === "0" ? projectSlug : `${projectSlug}-${attempt}`;
  const made = await page.request.post("/api/v1/users", {
    data: { username, password: authorPassword },
  });
  expect(made.status()).toBe(201);
  author = await browser.newContext({ baseURL: new URL(page.url()).origin });
  const login = await author.request.post("/api/v1/auth/login", {
    data: { username, password: authorPassword },
  });
  expect(login.status()).toBe(200);
  const project = await author.request.post("/api/v1/projects", {
    data: { slug, displayName: projectDisplayName },
  });
  expect(project.status()).toBe(201);
  projectId = ((await project.json()) as { project: { id: string } }).project.id;
  lastWriteAt = 0;
}

/**
 * 审查补的三条用例各自单跑（-g）时前面没用例铺路：这一轮的提交人、工程和第二条意见不在就自己建。
 * 整份跑的时候它们已经在了，什么都不做——提交、留言各受 60 秒限频，不能重复提交。
 */
export async function ensureTwo(page: Page, browser: Browser, testInfo: TestInfo): Promise<void> {
  if (projectId === "") await ensureAuthor(page, browser, testInfo);
  if ((await findItem(page, TWO)) === undefined) await submitFeedback(TWO, "idea");
}

export async function closeAuthor(): Promise<void> {
  await author?.close();
  author = undefined;
}

/**
 * 提交人的两次写之间要隔 60 秒（规格 FB-09）。窗口是后端进程内存里的常量，端到端起的是真后端，不为它另开配置项
 * （设计 11 裁决 6）：这里真等，等到离上一次写满 61 秒（多一秒余量）。按浏览器的钟算，比服务器的钟只会更早，
 * 所以不会少等。提交和留言都先过这一道（下面的 submitFeedback、replyFeedback）。
 */
async function waitForRateWindow(): Promise<void> {
  const remaining = lastWriteAt + 61_000 - Date.now();
  if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
}

/** 提交人自己登录了的那一个上下文：没建过提交人就直接说，别让用例带着空的那一个往下走。 */
function theAuthor(): BrowserContext {
  if (author === undefined) throw new Error("先调 ensureAuthor 建提交人");
  return author;
}

/** 提交一条意见（用户那一侧的路由，201 带回这条意见）。 */
export async function submitFeedback(
  text: string,
  type: "bug" | "idea" | "question" = "bug",
): Promise<FeedbackItem> {
  await waitForRateWindow();
  const response = await theAuthor().request.post("/api/v1/feedback", {
    data: { projectId, type, text },
  });
  expect(response.status()).toBe(201);
  lastWriteAt = Date.now();
  return ((await response.json()) as { item: FeedbackItem }).item;
}

/** 追加一条留言（用户那一侧的路由）。 */
export async function replyFeedback(id: string, text: string): Promise<FeedbackItem> {
  await waitForRateWindow();
  const response = await theAuthor().request.post(`/api/v1/feedback/${id}/replies`, {
    data: { text },
  });
  expect(response.status()).toBe(201);
  lastWriteAt = Date.now();
  return ((await response.json()) as { item: FeedbackItem }).item;
}

/** 提交人自己的意见（用户那一侧的路由）：没有内部备注的。 */
export async function readMine(): Promise<FeedbackItem[]> {
  const response = await theAuthor().request.get("/api/v1/feedback/mine");
  expect(response.status()).toBe(200);
  return ((await response.json()) as { items: FeedbackItem[] }).items;
}

/** 两个计数（管理员的路由），用例里对徽章和页面上的数。 */
export async function readCounts(page: Page): Promise<{ pending: number; questioned: number }> {
  const response = await page.request.get("/api/v1/feedback/counts");
  expect(response.status()).toBe(200);
  return (await response.json()) as { pending: number; questioned: number };
}

/** 管理员的清单（这一轮的工程），用例里按编号或正文找一条。 */
async function readList(page: Page): Promise<FeedbackItem[]> {
  const response = await page.request.get(`/api/v1/feedback?projectId=${projectId}`);
  expect(response.status()).toBe(200);
  return ((await response.json()) as { items: FeedbackItem[] }).items;
}

export async function readOne(page: Page, id: string): Promise<FeedbackItem | undefined> {
  return (await readList(page)).find((item) => item.id === id);
}

export async function findItem(page: Page, text: string): Promise<FeedbackItem | undefined> {
  return (await readList(page)).find((item) => item.text === text);
}

/**
 * 侧栏的徽章此刻该显示的字，以接口的计数为准（设计 11 裁决 1 的画法：待分拣优先，只有追问中时画追问中，都是零不画）。
 * 整套并跑、重试的那一轮不重置后端，池子里可能还有上一轮的意见，所以不写死数字。
 */
export async function expectBadge(page: Page, timeout = 65_000): Promise<void> {
  const counts = await readCounts(page);
  const nav = navItem(page);
  if (counts.pending > 0) {
    await expect(nav).toContainText(`待分拣 ${String(counts.pending)}`, { timeout });
    await expect(nav).not.toContainText("追问中");
  } else if (counts.questioned > 0) {
    await expect(nav).toContainText(`追问中 ${String(counts.questioned)}`, { timeout });
    await expect(nav).not.toContainText("待分拣");
  } else {
    await expect(nav).not.toContainText(/待分拣|追问中/, { timeout });
  }
}

// ---- Locators on the triage page ----

/** 侧栏「意见」那一项（徽章画在它里面；2026-12-06 起用 /^意见/ 锚定，区别于全员可见的「我的意见」）。 */
export const navItem = (page: Page): Locator =>
  page.getByRole("navigation", { name: "主导航" }).getByRole("link", { name: /^意见/ });

/** 意见清单里正文带着这几个字的那一条。 */
export const rowOf = (page: Page, needle: string): Locator =>
  page.getByRole("list", { name: "意见清单" }).locator("li").filter({ hasText: needle });

/** 收起的那一行（整行是一个按钮，aria-expanded）：窄屏的时间就在它里面（审查 D-04 的用例量它的位置）。 */
export const rowHead = (page: Page, needle: string): Locator => rowToggle(rowOf(page, needle));

/** 行首那个收起/展开的按钮。 */
const rowToggle = (row: Locator): Locator => row.locator(":scope > button[aria-expanded]");

/**
 * 行首状态标记里的那个词。断言状态只认它，别认整行的字：行下的处境句里也有「待分拣」这类词
 * （「在等提交人回话；回了话会回到待分拣」），整行匹配在追问中就已经空过了——2026-12-03 第一轮实弹，
 * 量出来「回话 → 待分拣 28 毫秒」其实是这句话先被匹配上了。
 */
export const statusBadge = (row: Locator, label: string): Locator =>
  rowToggle(row).getByText(label, { exact: true });

/** 展开这一条（已经开着就不动）。 */
/** 展开这一条（已经开着就不动）。等的是内部备注的框：它任何状态下都有（任务说明只有待分拣才有）。 */
export async function openRow(page: Page, needle: string): Promise<Locator> {
  const row = rowOf(page, needle);
  await expect(row).toBeVisible({ timeout: 15_000 });
  const toggle = rowToggle(row);
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true", { timeout: 15_000 });
  await expect(row.getByLabel("内部备注", { exact: true })).toBeVisible({ timeout: 15_000 });
  return row;
}

/** 量到的时间记在注解里，也打一行到输出：规格的「60 秒内」「两拍」是实数，报告里要有真读数（同队列页的 timed）。 */
export function timed(testInfo: TestInfo, what: string, started: number): void {
  const line = `${what}：${String(Date.now() - started)} 毫秒`;
  testInfo.annotations.push({ type: "timing", description: line });
  console.log(`[timing] ${line}`);
}

/** 追问、内部备注：点一下（规格 FB-41）。 */
export async function question(page: Page, needle: string, text: string): Promise<void> {
  const row = await openRow(page, needle);
  await row.getByLabel("要提交人补充的问题").fill(text);
  await row.getByRole("button", { name: "追问", exact: true }).click();
}

export async function note(page: Page, needle: string, text: string): Promise<void> {
  const row = await openRow(page, needle);
  await row.getByLabel("内部备注", { exact: true }).fill(text);
  await row.getByRole("button", { name: "记备注", exact: true }).click();
}

export const acceptButton = (row: Locator): Locator =>
  row.getByRole("button", { name: "接受进队列", exact: true });
export const rejectButton = (row: Locator): Locator =>
  row.getByRole("button", { name: "驳回", exact: true });

export { shot };
