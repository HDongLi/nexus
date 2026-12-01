// Helpers for the sessions specs: the locators, typing a message, opening a sandbox, one sandbox's card,
// and opening a project's sessions page. 2026-12-01 (T-0066) they moved here from sessions.spec.ts, the
// same way and for the same reason as queue-kit.ts: the archive walkthrough (spec A-79) needed them too
// and that spec was near the 400-line ceiling. Nothing here decides anything.
//
// The archive spec's own project lives here too (its name and the step every test opens with), named
// after the retry count like queue-kit.ts: a serial group is retried as a whole and a retry does not
// reset the backend, so every attempt gets its own project.
import { expect, type Locator, type Page, type TestInfo } from "@playwright/test";

export const sessionsNav = (page: Page) => page.getByRole("link", { name: "会话", exact: true });
export const flow = (page: Page) => page.locator('[aria-label="消息流"]');
export const messageInput = (page: Page) => page.getByLabel("消息", { exact: true });
export const sendButton = (page: Page) => page.getByRole("button", { name: "发送", exact: true });
export const sandboxPanel = (page: Page) => page.getByRole("region", { name: "沙盒面板" });
export const sessionList = (page: Page) => page.getByRole("list", { name: "会话清单" });

/** 头部的「删除」（A-79）：只在选中聊天位时出现。确认态它换了字，这个定位器就对不上了。 */
export const removeButton = (page: Page) => page.getByRole("button", { name: "删除", exact: true });
/** 「删除」的确认态。可访问的名字是「确认态的文字。后果那一句」，所以用前缀匹配。 */
export const removeArmed = (page: Page) => page.getByRole("button", { name: /^再点一次删除/ });

export async function send(page: Page, text: string): Promise<void> {
  await messageInput(page).fill(text);
  await sendButton(page).click();
}

/** 开一个沙盒并等到它的卡出现在面板里；卡要按任务名点，面板里可能同时有别的沙盒。 */
export async function createSandbox(page: Page, task: string): Promise<void> {
  await sandboxPanel(page).getByLabel("任务名").fill(task);
  await sandboxPanel(page).getByRole("button", { name: "开沙盒" }).click();
  await expect(cardOf(page, task)).toBeVisible({ timeout: 30_000 });
}

/** 沙盒面板里某个任务的卡（不管它在役还是已合入）。 */
export const cardOf = (page: Page, task: string): Locator =>
  sandboxPanel(page).locator("li").filter({ hasText: task });

/** 侧栏「会话」进总览，总览里点进一个工程的会话页；回工程编号。 */
export async function openSessionsPage(page: Page, displayName: string): Promise<string> {
  await page.goto("/sessions");
  await sessionsNav(page).waitFor();
  await page.getByRole("link", { name: displayName }).first().click();
  await page.waitForURL(/\/sessions\/[0-9a-f-]{36}/);
  const found = /\/sessions\/([0-9a-f-]{36})/.exec(page.url());
  const id = found?.[1];
  if (id === undefined) throw new Error("会话页的地址里没有工程编号");
  await expect(page.getByRole("heading", { name: displayName })).toBeVisible({ timeout: 15_000 });
  return id;
}

// ---- Reads through the page's own origin ----

export interface SessionRow {
  id: string;
  kind: string;
  name: string;
  /** 收起的时刻；没收起是空串（规格 A-01 的表）。 */
  archivedAt: string;
}

/** 问接口要一个工程的会话清单（和页面同一个源）。清单接口只回没收起的（A-76）。 */
export async function readSessions(page: Page, projectId: string): Promise<SessionRow[]> {
  const response = await page.request.get(`/api/v1/projects/${projectId}/sessions`);
  expect(response.status()).toBe(200);
  return ((await response.json()) as { sessions: SessionRow[] }).sessions;
}

/** 清单里叫这个名字的那一段；找不到是走查本身错了，直接说清是哪一段。 */
export async function sessionNamed(
  page: Page,
  projectId: string,
  name: string,
): Promise<SessionRow> {
  const session = (await readSessions(page, projectId)).find((row) => row.name === name);
  if (session === undefined) throw new Error(`会话清单里没有叫「${name}」的`);
  return session;
}

/** 按编号读一段会话：收起的也读得到（A-76），页面上的「删除」只是收起、不删记录（A-75）。 */
export async function readSession(page: Page, projectId: string, sessionId: string) {
  const response = await page.request.get(`/api/v1/projects/${projectId}/sessions/${sessionId}`);
  expect(response.status()).toBe(200);
  return (await response.json()) as { session: SessionRow };
}

// ---- The archive spec's own project ----

/** 这一轮尝试的标记：工程名带着它，重试的那一轮用自己的工程（重试不重置后端数据）。 */
const stamp = Date.now().toString(36);

const ownName = (retry: number): { slug: string; displayName: string } => ({
  slug: `e2e-sess-arc-${stamp}-${String(retry)}`,
  displayName: `收起演示工程 ${String(retry)}`,
});

/**
 * 建这个 spec 自己的工程并打开它的会话页，回工程编号；上一次尝试留下的同名工程直接复用。
 * 串行的一组每次重试整体重来，上一次留下的聊天位会占着名字——各次用自己的工程就从干净的开始。
 * 有没有这个工程问接口，不数页面上的清单：清单要等加载，数它会在加载完之前数出 0
 * （2026-12-01 实弹：第二条走查因此重复去建，撞了短名，对话框关不上）。
 */
export async function openOwnSessions(page: Page, testInfo: TestInfo): Promise<string> {
  const { slug, displayName } = ownName(testInfo.retry);
  const listed = await page.request.get("/api/v1/projects");
  expect(listed.status()).toBe(200);
  const projects = ((await listed.json()) as { projects: { slug: string }[] }).projects;
  if (!projects.some((project) => project.slug === slug)) {
    await page.goto("/projects");
    await page.getByRole("button", { name: "新建工程" }).first().click();
    const dialog = page.getByRole("dialog", { name: "新建工程" });
    await dialog.getByLabel("短名", { exact: true }).fill(slug);
    await dialog.getByLabel("显示名", { exact: true }).fill(displayName);
    await dialog.getByRole("button", { name: "创建" }).click();
    await expect(dialog).toBeHidden({ timeout: 30_000 });
  } else {
    testInfo.annotations.push({ type: "retry", description: "复用上一次留下的工程" });
  }
  return openSessionsPage(page, displayName);
}
