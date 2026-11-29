// Helpers for the queue spec (2026-11-29, fifth slice): the locators, the two ways to type
// something in, reads through the page's own origin, screenshots and timings. They live in their
// own file only because of the 400-line ceiling on queue.spec.ts; nothing here decides anything.
// 2026-11-30 (T-0043): the spec's own project, its addresses and the steps every test opens with
// moved here for the same reason (one more test would have taken the spec past the ceiling).
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, type Locator, type Page, type TestInfo } from "@playwright/test";

export const flow = (page: Page) => page.locator('[aria-label="消息流"]');
export const sandboxPanel = (page: Page) => page.getByRole("region", { name: "沙盒面板" });
export const sessionList = (page: Page) => page.getByRole("list", { name: "会话清单" });

/** 一行任务，按说明里的那几个字找；在途的和已收场的两张清单里一起找（任务换块不用换定位器）。 */
export const taskRow = (page: Page, needle: string) =>
  page
    .getByRole("list", { name: /在途任务|最近收场/ })
    .locator("li")
    .filter({ hasText: needle });

/** The name the queue gives the sandbox it opens for a task: modules/queue/shared.ts taskName. */
export const sandboxName = (taskId: string): string =>
  `task-${taskId.replaceAll("-", "").slice(0, 12)}-1`;

export async function send(page: Page, text: string): Promise<void> {
  await page.getByLabel("消息", { exact: true }).fill(text);
  await page.getByRole("button", { name: "发送", exact: true }).click();
}

export async function enqueue(page: Page, text: string): Promise<void> {
  await page.getByLabel("任务说明").fill(text);
  await page.getByRole("button", { name: "入队", exact: true }).click();
}

export interface TaskRow {
  id: string;
  status: string;
  text: string;
  sandboxId: string;
  /** The receipt that put the task in waiting (a number), or null when it waits for another reason. */
  waitingReceiptSeq: number | null;
}

export interface SandboxRow {
  id: string;
  task: string;
  sessionId: string;
  state: string;
  ahead: number | null;
}

/**
 * 问接口要一个工程的任务清单（和页面同一个源：页面自己的源经开发服务器转给后端）。
 * 不说是哪个工程就是这个 spec 的那一个（下面的 projectId，打开之后才有值）。
 */
export async function readTasks(page: Page, project: string = projectId): Promise<TaskRow[]> {
  const response = await page.request.get(`/api/v1/projects/${project}/queue/tasks`);
  expect(response.status()).toBe(200);
  return ((await response.json()) as { tasks: TaskRow[] }).tasks;
}

export async function readSandboxes(
  page: Page,
  project: string = projectId,
): Promise<SandboxRow[]> {
  const response = await page.request.get(`/api/v1/projects/${project}/sandboxes`);
  expect(response.status()).toBe(200);
  return ((await response.json()) as { sandboxes: SandboxRow[] }).sandboxes;
}

/**
 * Screenshots for a person to look at. Only when E2E_SHOTS_DIR is set (a reviewer's run); a normal
 * run, local or CI, leaves no files behind.
 */
export async function shot(page: Page, name: string): Promise<void> {
  const dir = process.env.E2E_SHOTS_DIR;
  if (dir === undefined || dir === "") return;
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: join(dir, `${name}.png`), fullPage: true });
}

/** 量到的时间记在注解里：规格 Q-60 的「10 秒内在跑」是实数，报告里要有真读数。 */
export function timed(testInfo: TestInfo, what: string, started: number): void {
  testInfo.annotations.push({
    type: "timing",
    description: `${what}：${String(Date.now() - started)} 毫秒`,
  });
}

// ---- The spec's project and its addresses ----

/** 这一轮尝试的标记：工程名带着它，重试的那一轮用自己的工程（重试不重置后端数据）。 */
const stamp = Date.now().toString(36);
let projectId = "";

export const queueUrl = (): string => `/projects/${projectId}/queue`;
export const sessionsUrl = (session?: string): string =>
  `/sessions/${projectId}${session === undefined ? "" : `?session=${session}`}`;
export const projectUrl = (): string => `/projects/${projectId}`;
/** 这个工程此刻的编号（openOwnQueue 打开之后才有值）。 */
export const currentProjectId = (): string => projectId;

/** 工程详情里「最新提交」的标题那一格。 */
export const latestSubject = (page: Page): Locator => page.locator('dt:has-text("标题") + dd');

/** 建这一轮自己的工程并打开它的队列页；上一次尝试留下的同名工程直接复用（重试不重置后端数据）。 */
export async function openOwnQueue(page: Page, testInfo: TestInfo): Promise<void> {
  const slug = `e2e-queue-${stamp}-${String(testInfo.retry)}`;
  const displayName = `队列演示工程 ${String(testInfo.retry)}`;
  await page.goto("/projects");
  const rows = page.getByRole("list", { name: "工程清单" }).locator("li");
  if ((await rows.filter({ hasText: slug }).count()) === 0) {
    await page.getByRole("button", { name: "新建工程" }).first().click();
    const dialog = page.getByRole("dialog", { name: "新建工程" });
    await dialog.getByLabel("短名", { exact: true }).fill(slug);
    await dialog.getByLabel("显示名", { exact: true }).fill(displayName);
    await dialog.getByRole("button", { name: "创建" }).click();
    await expect(dialog).toBeHidden({ timeout: 30_000 });
  } else {
    testInfo.annotations.push({ type: "retry", description: "复用上一次留下的工程" });
  }
  await rows.filter({ hasText: slug }).first().click();
  await page.waitForURL(/\/projects\/[0-9a-f-]{36}$/);
  const found = /\/projects\/([0-9a-f-]{36})/.exec(page.url());
  const id = found?.[1];
  if (id === undefined) throw new Error("工程详情的地址里没有工程编号");
  projectId = id;
  await page.goto(queueUrl());
  await expect(page.getByRole("heading", { level: 1, name: /^任务队列 · / })).toBeVisible({
    timeout: 15_000,
  });
}

/** 清单里说明带着这几个字的那一条；找不到是走查本身错了，直接说清是哪一条。 */
export async function taskWith(page: Page, needle: string): Promise<TaskRow> {
  const task = (await readTasks(page, projectId)).find((row) => row.text.includes(needle));
  if (task === undefined) throw new Error(`任务清单里没有「${needle}」`);
  return task;
}

/** 这一条任务用的沙盒（会话编号、任务名都在上面）：「去会话里回话」要对的就是它。 */
export async function sandboxOfTask(page: Page, needle: string): Promise<SandboxRow> {
  const task = await taskWith(page, needle);
  const box = (await readSandboxes(page, projectId)).find((row) => row.id === task.sandboxId);
  if (box === undefined) throw new Error(`沙盒清单里没有「${needle}」的沙盒`);
  return box;
}

/**
 * 在沙盒面板里两步废弃一个任务名的沙盒，等到它的卡出列（没有提交、没有改动的沙盒不用强制，A-57）。
 * 2026-11-30（T-0043）：「等人→回话→废弃沙盒→再等人」那条用例用它。
 */
export async function discardSandboxCard(page: Page, task: string): Promise<void> {
  const card = sandboxPanel(page).locator("li").filter({ hasText: task });
  await card.getByRole("button", { name: "废弃", exact: true }).click();
  await card.getByRole("button", { name: "再点一次废弃" }).click();
  await expect(card).toHaveCount(0, { timeout: 60_000 });
}
