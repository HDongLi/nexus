// Queue spec tail walkthroughs extracted so queue.spec.ts stays <= 300 lines (2026-12-12 T-0138).
import { expect, type Page, type TestInfo } from "@playwright/test";
import {
  currentProjectId,
  discardSandboxCard,
  enqueue,
  flow,
  openOwnQueue,
  queueUrl,
  readSandboxes,
  readTasks,
  sandboxOfTask,
  sandboxPanel,
  send,
  sessionList,
  sessionsUrl,
  shot,
  taskRow,
  taskWith,
} from "./queue-kit.ts";
import { signIn } from "./sign-in.ts";

export async function walkthroughQueueCancelTwoClicks(page: Page): Promise<void> {
  await signIn(page);
  await page.goto(queueUrl());
  await enqueue(page, "队列走查三：不带暗号，只会回声，一直占着在跑");
  const row = taskRow(page, "队列走查三");
  await expect(row.getByText("在跑", { exact: true })).toBeVisible({ timeout: 20_000 });
  await page.goto(sessionsUrl());
  await expect(sandboxPanel(page).getByText("在役 1 · 配额 2")).toBeVisible({ timeout: 30_000 });
  await page.goto(queueUrl());
  await expect(row.getByText("在跑", { exact: true })).toBeVisible({ timeout: 15_000 });
  const cancelButton = row.getByRole("button", { name: "取消", exact: true });
  expect((await cancelButton.boundingBox())?.height ?? 99).toBeLessThanOrEqual(34);
  await cancelButton.click();
  const armedButton = row.getByRole("button", { name: "再点一次取消" });
  await expect(armedButton).toBeVisible();
  expect((await armedButton.boundingBox())?.height ?? 99).toBeLessThanOrEqual(34);
  await shot(page, "04-queue-confirm-first-click");
  await expect(row.getByRole("button", { name: "取消", exact: true })).toBeVisible({
    timeout: 15_000,
  });
  await expect(row.getByText("在跑", { exact: true })).toBeVisible();
  await row.getByRole("button", { name: "取消", exact: true }).click();
  await row.getByRole("button", { name: "再点一次取消" }).click();
  await expect(row.getByText("已取消", { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(
    page.getByRole("list", { name: "最近收场" }).locator("li").filter({ hasText: "队列走查三" }),
  ).toBeVisible();
  await expect(row.getByRole("button", { name: "重试", exact: true })).toBeVisible();
  await expect
    .poll(
      async () =>
        (await readSandboxes(page, currentProjectId())).every((item) => item.state === "merged"),
      { timeout: 60_000 },
    )
    .toBe(true);
  await page.goto(sessionsUrl());
  await expect(sandboxPanel(page).getByText("在役 0 · 配额 2")).toBeVisible({ timeout: 30_000 });
}

export async function walkthroughQueueBlocked422(page: Page): Promise<void> {
  await signIn(page);
  await page.goto(queueUrl());
  await page.route(/\/api\/v1\/projects\/[^/]+\/queue\/tasks$/, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    await route.fulfill({
      status: 422,
      contentType: "application/json",
      body: JSON.stringify({
        error: {
          code: "queue_text_blocked",
          message: "安检拦下了这段任务说明：疑似向外传凭据",
          requestId: "e2e-422",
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
  await enqueue(page, "队列走查拦截：这段不该入队");
  await expect(page.getByText("任务说明被拦下了")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("github-token × 2、jwt × 1")).toBeVisible();
  await expect(page.getByLabel("任务说明")).toHaveValue("队列走查拦截：这段不该入队");
  expect((await readTasks(page)).some((task) => task.text.includes("队列走查拦截"))).toBe(false);
}

export async function walkthroughQueueNoStaleRuling(page: Page, testInfo: TestInfo): Promise<void> {
  // 页面向回执接口发的每一个请求只许按序号取（T-0043）；排除 T-0098 侧栏徽标无 projectId 的全应用轮询（2026-12-06）。
  const receiptRequests: string[] = [];
  page.on("request", (request) => {
    const url = request.url();
    if (url.includes("/api/v1/receipts?") && url.includes("projectId=")) receiptRequests.push(url);
  });
  await signIn(page);
  if (currentProjectId() === "") await openOwnQueue(page, testInfo);
  else await page.goto(queueUrl());
  await enqueue(page, "队列走查四：FAKE_BLOCKED FAKE_ASK 裁决过一次，后来沙盒没了");
  const row = taskRow(page, "队列走查四");
  await expect(row.getByText("等人", { exact: true })).toBeVisible({ timeout: 60_000 });
  await expect(row.getByText("受阻，需要人裁决。")).toBeVisible({ timeout: 30_000 });
  const first = await taskWith(page, "队列走查四");
  const box = await sandboxOfTask(page, "队列走查四");
  await page.goto(sessionsUrl(box.sessionId));
  await expect(sessionList(page).locator('[aria-current="true"]')).toContainText(box.task, {
    timeout: 15_000,
  });
  await send(page, "收到，按原计划继续，先看一下现状");
  await expect(flow(page).getByText("收到，按原计划继续，先看一下现状")).toHaveCount(2, {
    timeout: 30_000,
  });
  await page.goto(queueUrl());
  await expect(row.getByText("在跑", { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(row.getByText("受阻，需要人裁决。")).toHaveCount(0);
  await page.goto(sessionsUrl());
  await discardSandboxCard(page, box.task);
  await page.goto(queueUrl());
  await expect(row.getByText("等人", { exact: true })).toBeVisible({ timeout: 60_000 });
  await expect(row.getByText(/沙盒已经被废弃/)).toBeVisible();
  await expect(row.getByText("受阻，需要人裁决。")).toHaveCount(0);
  await expect(row.getByText("代理的回执（要人裁决）")).toHaveCount(0);
  await expect(row.getByText("下一步怎么走")).toHaveCount(0);
  await shot(page, "08-queue-waiting-no-stale-ruling");
  expect(first.waitingReceiptSeq).not.toBeNull();
  expect((await taskWith(page, "队列走查四")).waitingReceiptSeq).toBeNull();
  const seq = first.waitingReceiptSeq ?? 0;
  const asked = receiptRequests.map((url) => {
    const params = new URL(url).searchParams;
    return { projectId: params.get("projectId"), after: params.get("after") };
  });
  expect(asked.length).toBeGreaterThan(0);
  for (const one of asked)
    expect(one).toEqual({ projectId: currentProjectId(), after: String(seq - 1) });
}
