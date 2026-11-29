// Helpers for the queue spec (2026-11-29, fifth slice): the locators, the two ways to type
// something in, reads through the page's own origin, screenshots and timings. They live in their
// own file only because of the 400-line ceiling on queue.spec.ts; nothing here decides anything.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, type TestInfo } from "@playwright/test";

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
}

export interface SandboxRow {
  id: string;
  task: string;
  sessionId: string;
  state: string;
  ahead: number | null;
}

/** 问接口要这个工程的任务清单（和页面同一个源：页面自己的源经开发服务器转给后端）。 */
export async function readTasks(page: Page, projectId: string): Promise<TaskRow[]> {
  const response = await page.request.get(`/api/v1/projects/${projectId}/queue/tasks`);
  expect(response.status()).toBe(200);
  return ((await response.json()) as { tasks: TaskRow[] }).tasks;
}

export async function readSandboxes(page: Page, projectId: string): Promise<SandboxRow[]> {
  const response = await page.request.get(`/api/v1/projects/${projectId}/sandboxes`);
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
