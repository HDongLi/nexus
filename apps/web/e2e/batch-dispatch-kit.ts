// Helpers for `batch-dispatch.spec.ts` (extracted 2026-12-10 T-0114 to keep modified spec <= 300 lines).
import { expect, type Locator, type Page } from "@playwright/test";
import { expectFitsHorizontally } from "./servers-kit.ts";

export const focusHeader = (page: Page): Locator =>
  page.getByRole("region", { name: "选中工程抬头" });
export const workstationList = (page: Page): Locator =>
  page.getByRole("list", { name: "施工工位列表" });
export const batchDialog = (page: Page): Locator => page.getByRole("dialog", { name: "批量派单" });
export const pickerList = (dialog: Locator): Locator =>
  dialog.getByRole("list", { name: "批量派单可选工程清单" });
export const resultsList = (dialog: Locator): Locator =>
  dialog.getByRole("list", { name: "批量派单结果" });

export interface CreatedProject {
  id: string;
  slug: string;
  displayName: string;
}

export async function ensureProject(
  page: Page,
  slug: string,
  displayName: string,
): Promise<CreatedProject> {
  const created = await page.request.post("/api/v1/projects", {
    data: { slug, displayName, avatar: "" },
  });
  if (created.status() === 201) {
    return ((await created.json()) as { project: CreatedProject }).project;
  }
  const listed = await page.request.get("/api/v1/projects");
  expect(listed.status()).toBe(200);
  const found = ((await listed.json()) as { projects: CreatedProject[] }).projects.find(
    (item) => item.slug === slug,
  );
  if (found === undefined) throw new Error(`准备工程 ${slug} 失败`);
  return found;
}

export async function expectDialogFitsHorizontally(page: Page): Promise<void> {
  await expectFitsHorizontally(page);
  const fits = await page.evaluate(() => {
    const dialog = document.querySelector("dialog[open]");
    if (!(dialog instanceof HTMLElement)) return false;
    const card = dialog.firstElementChild;
    return (
      dialog.scrollWidth <= dialog.clientWidth + 1 &&
      (!(card instanceof HTMLElement) || card.scrollWidth <= card.clientWidth + 1)
    );
  });
  expect(fits, "批量派单对话框在窄屏下不该横向溢出").toBe(true);
}

/** 拦截 `POST /api/v1/batch-dispatch` 模拟 422 安检拦截响应（BD-13）。 */
export async function mockBlockedBatchDispatch(page: Page): Promise<void> {
  await page.route("**/api/v1/batch-dispatch", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    await route.fulfill({
      status: 422,
      contentType: "application/json",
      body: JSON.stringify({
        error: {
          code: "batch_dispatch_text_blocked",
          message: "安检拦下了这段任务说明：疑似向外传凭据",
          requestId: "e2e-bd-422",
          details: {
            hits: [
              { type: "github-token", count: 2 },
              { type: "jwt", count: 1 },
            ],
          },
        },
      }),
    });
  });
}
