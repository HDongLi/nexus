// User-facing feedback page end-to-end walkthrough (2026-12-06, Prod Face P2b / R191, spec FB-01..FB-15).
// Covers: regular user submission, inline validation, real 429 rate-limit notice, like/unlike toggle
// + persistence, local filters, hiding admin internal notes (FB-15), e2e_other visibility isolation,
// 500 refresh error preservation (with requestId), 430px narrow viewport fit (after sidebar slide-out),
// and real user reply auto-reopening a rejected item back to pending (FB-14). Zero native dialogs.
import { expect, test, type Locator, type Page } from "@playwright/test";
import { ACCOUNTS } from "./accounts.ts";
import { expectFitsHorizontally, recordRequests } from "./servers-kit.ts";
import { signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

const stamp = Date.now().toString(36);
const FIRST_TEXT = `用户意见走查 ${stamp}：希望列表支持按状态快速过滤`;
const RATE_TEXT = `限频测试 ${stamp}：连发第二条应该被 429 挡下并保留文本`;
const INTERNAL_SECRET = `INTERNAL_SECRET_${stamp}_DO_NOT_LEAK`;
const REJECT_REASON = `驳回理由 ${stamp}：请先补充具体页面截图`;
const REPLY_TEXT = `用户补充留言 ${stamp}：已补全复现步骤，请重新查看`;

const myList = (page: Page): Locator => page.getByRole("list", { name: "我的意见清单" });
const rowOf = (page: Page, needle: string): Locator =>
  myList(page).locator("li").filter({ hasText: needle });
const rowToggle = (row: Locator): Locator => row.locator(":scope > button[aria-expanded]");
const statusBadge = (row: Locator, label: string): Locator =>
  rowToggle(row).getByText(label, { exact: true });

async function ensureExpanded(row: Locator): Promise<void> {
  const toggle = rowToggle(row);
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true", { timeout: 15_000 });
}

test.describe("用户侧意见页（/my-feedback）", () => {
  test("提意见、429 限频、点赞切换、筛选、隐去内部备注、隔离、500 保留已有行、窄屏适配与留言自动重开", async ({
    browser,
    page,
    baseURL,
  }) => {
    test.setTimeout(150_000);
    const cleanAdmin = watchForMistakes(page);
    await signIn(page, ACCOUNTS.main);

    const retry = String(test.info().retry);
    const username = `e2e_myfb_${stamp}_${retry}`;
    const password = "myfb-password-1";
    const projectSlug = `e2e-myfb-proj-${stamp}-${retry}`;
    const projectTitle = `我的意见演示 ${stamp}-${retry}`;

    // 管理员创建普通测试账号；工程由该普通账号创建（创建者天然可见，且对 e2e_other 不可见）。
    const made = await page.request.post("/api/v1/users", {
      data: { username, password },
    });
    expect(made.status()).toBe(201);

    const ctxOptions = baseURL === undefined ? {} : { baseURL };
    const userCtx = await browser.newContext(ctxOptions);
    const otherCtx = await browser.newContext(ctxOptions);
    try {
      const userPage = await userCtx.newPage();
      const cleanUser = watchForMistakes(userPage);

      await signIn(userPage, { username, password });
      const createdProj = await userPage.request.post("/api/v1/projects", {
        data: { slug: projectSlug, displayName: projectTitle },
      });
      expect(createdProj.status()).toBe(201);
      const projectId = ((await createdProj.json()) as { project: { id: string } }).project.id;

      // 1. all 模式下登录后先切侧栏「应用门户」落 /apps，普通用户看得到「我的意见」，看不到管理员专用的「意见」（/^意见/）。
      await userPage
        .getByRole("group", { name: "导航视角" })
        .getByRole("button", { name: "应用门户", exact: true })
        .click();
      await expect(userPage).toHaveURL(/\/apps$/, { timeout: 15_000 });
      const myNav = userPage
        .getByRole("navigation", { name: "主导航" })
        .getByRole("link", { name: "我的意见", exact: true });
      await expect(myNav).toBeVisible({ timeout: 15_000 });
      await expect(
        userPage.getByRole("navigation", { name: "主导航" }).getByRole("link", { name: /^意见/ }),
      ).toHaveCount(0);

      await myNav.click();
      await expect(userPage.getByRole("heading", { level: 1, name: "我的意见" })).toBeVisible({
        timeout: 15_000,
      });
      await expect(userPage.getByText(/还没有意见/)).toBeVisible({ timeout: 15_000 });

      // 2. 行内校验：未选工程且正文为空时，拦截在浏览器侧，不发 POST /api/v1/feedback。
      const sent = recordRequests(userPage);
      const beforeValidation = sent.length;
      await userPage.getByRole("button", { name: "提交意见", exact: true }).click();
      await expect(userPage.getByText("先选一个工程。")).toBeVisible();
      await expect(userPage.getByText("先写一句。")).toBeVisible();
      expect(
        sent
          .slice(beforeValidation)
          .filter((req) => req.method === "POST" && req.url.endsWith("/api/v1/feedback")),
      ).toEqual([]);

      // 3. 提交一条意见（真接口 POST /api/v1/feedback -> 201）。
      await userPage.getByLabel("工程", { exact: true }).selectOption(projectId);
      await userPage.getByLabel("类型", { exact: true }).selectOption("idea");
      await userPage.getByLabel("意见内容", { exact: true }).fill(FIRST_TEXT);
      await userPage.getByRole("button", { name: "提交意见", exact: true }).click();
      const submittedAt = Date.now();

      await expect(userPage.getByText("意见已提交")).toBeVisible({ timeout: 15_000 });
      const row = rowOf(userPage, FIRST_TEXT);
      await expect(row).toBeVisible({ timeout: 15_000 });
      await expect(statusBadge(row, "待分拣")).toBeVisible();
      await expect(row).toContainText(projectTitle);
      await expect(row).toContainText("想法");

      // 4. 60 秒限频 429 实弹（紧接提交后立刻再提）：Notice 常显「提得太快了」且保留输入内容。
      await userPage.getByLabel("意见内容", { exact: true }).fill(RATE_TEXT);
      await userPage.getByRole("button", { name: "提交意见", exact: true }).click();
      await expect(userPage.getByText("提得太快了")).toBeVisible({ timeout: 15_000 });
      await expect(userPage.getByLabel("意见内容", { exact: true })).toHaveValue(RATE_TEXT);

      // 5. 点赞 / 取消赞（PUT /api/v1/feedback/{id}/like）并验证刷新后保留。
      await ensureExpanded(row);
      const likeBtn = row.getByRole("button", { name: /^(赞|已赞) \d+$/ });
      await expect(likeBtn).toHaveAttribute("aria-pressed", "false");
      await expect(likeBtn).toContainText("赞 0");
      await likeBtn.click();
      await expect(likeBtn).toHaveAttribute("aria-pressed", "true", { timeout: 15_000 });
      await expect(likeBtn).toContainText("已赞 1");
      await likeBtn.click();
      await expect(likeBtn).toHaveAttribute("aria-pressed", "false", { timeout: 15_000 });
      await expect(likeBtn).toContainText("赞 0");
      await likeBtn.click();
      await expect(likeBtn).toHaveAttribute("aria-pressed", "true", { timeout: 15_000 });

      await userPage.reload();
      await expect(rowOf(userPage, FIRST_TEXT)).toBeVisible({ timeout: 15_000 });
      await ensureExpanded(rowOf(userPage, FIRST_TEXT));
      await expect(
        rowOf(userPage, FIRST_TEXT).getByRole("button", { name: /^已赞 1$/ }),
      ).toHaveAttribute("aria-pressed", "true");

      // 6. 本地筛选：按状态筛出空态，点「清除筛选」恢复。
      await userPage.getByLabel("筛选状态", { exact: true }).selectOption("done");
      await expect(userPage.getByText("没有符合筛选的意见。")).toBeVisible();
      await userPage.getByRole("button", { name: "清除筛选" }).first().click();
      await expect(rowOf(userPage, FIRST_TEXT)).toBeVisible();

      // 7. 管理员记内部备注并驳回：用户刷新看到驳回理由与重开提示，绝不看到内部备注（规格 FB-15）。
      const mineRes = await userPage.request.get("/api/v1/feedback/mine");
      expect(mineRes.status()).toBe(200);
      const feedbackId = (
        (await mineRes.json()) as { items: Array<{ id: string; text: string }> }
      ).items.find((entry) => entry.text === FIRST_TEXT)?.id;
      expect(feedbackId).toBeDefined();

      const noteRes = await page.request.post(`/api/v1/feedback/${feedbackId ?? ""}/note`, {
        data: { text: INTERNAL_SECRET },
      });
      expect(noteRes.status()).toBe(200);
      const rejectRes = await page.request.post(`/api/v1/feedback/${feedbackId ?? ""}/reject`, {
        data: { text: REJECT_REASON },
      });
      expect(rejectRes.status()).toBe(200);

      await userPage.getByRole("button", { name: "刷新" }).click();
      const rejectedRow = rowOf(userPage, FIRST_TEXT);
      await expect(statusBadge(rejectedRow, "已驳回")).toBeVisible({ timeout: 15_000 });
      await ensureExpanded(rejectedRow);
      await expect(rejectedRow.getByText(REJECT_REASON)).toBeVisible();
      await expect(rejectedRow.getByRole("button", { name: "发送留言并重开" })).toBeVisible();
      await expect(userPage.locator("body")).not.toContainText(INTERNAL_SECRET);

      // 8. 可见性隔离：e2e_other 看不到本工程与本条意见。
      const otherPage = await otherCtx.newPage();
      const cleanOther = watchForMistakes(otherPage);
      await signIn(otherPage, ACCOUNTS.other);
      await otherPage.goto("/my-feedback");
      await expect(otherPage.getByRole("heading", { level: 1, name: "我的意见" })).toBeVisible({
        timeout: 15_000,
      });
      await expect(otherPage.getByText("暂时没有可提交的工程")).toBeVisible({ timeout: 15_000 });
      await expect(otherPage.getByText(/还没有意见/)).toBeVisible();
      await expect(otherPage.locator("body")).not.toContainText(FIRST_TEXT);
      await expect(otherPage.locator("body")).not.toContainText(projectTitle);
      cleanOther();

      // 9. 刷新撞上 500：常显「我的意见拉取失败」与请求号，同时保留已加载的列表行，不伪装成空态。
      const mineRoute = /\/api\/v1\/feedback\/mine$/;
      await userPage.route(mineRoute, (route) =>
        route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({
            error: {
              code: "internal_error",
              message: "模拟拉取失败",
              requestId: "req-myfb-500",
            },
          }),
        }),
      );
      await userPage.getByRole("button", { name: "刷新" }).click();
      await expect(userPage.getByText("我的意见拉取失败")).toBeVisible({ timeout: 15_000 });
      await expect(userPage.getByText("请求号 req-myfb-500")).toBeVisible();
      await expect(rowOf(userPage, FIRST_TEXT)).toBeVisible();
      await expect(userPage.getByText(/还没有意见/)).toHaveCount(0);
      await userPage.unroute(mineRoute);
      await userPage.getByRole("button", { name: "刷新" }).click();
      await expect(userPage.getByText("我的意见拉取失败")).toHaveCount(0, { timeout: 15_000 });

      // 10. 430px 窄屏适配：先等侧栏抽屉异步滑出窗口左边再量横向溢出，并确认窄屏时间落在行内。
      await userPage.setViewportSize({ width: 430, height: 860 });
      await expect
        .poll(async () => (await userPage.locator("aside").first().boundingBox())?.x ?? 0, {
          timeout: 10_000,
        })
        .toBeLessThanOrEqual(-240);
      await expectFitsHorizontally(userPage);
      const head = rowToggle(rowOf(userPage, FIRST_TEXT));
      const narrowTime = head.locator("time").filter({ visible: true });
      await expect(narrowTime).toHaveCount(1);
      const timeBox = await narrowTime.boundingBox();
      const headBox = await head.boundingBox();
      expect(timeBox).not.toBeNull();
      expect(headBox).not.toBeNull();
      expect((timeBox?.x ?? 0) + (timeBox?.width ?? 0)).toBeLessThanOrEqual(
        (headBox?.x ?? 0) + (headBox?.width ?? 0),
      );
      await userPage.setViewportSize({ width: 1280, height: 800 });

      // 11. 满 60 秒限频窗口后追加留言：已驳回的意见自动重开回到「待分拣」（规格 FB-14），内部备注仍不外露。
      const remaining = submittedAt + 61_000 - Date.now();
      if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));

      const reopenRow = rowOf(userPage, FIRST_TEXT);
      await ensureExpanded(reopenRow);
      await reopenRow.getByLabel("追加留言", { exact: true }).fill(REPLY_TEXT);
      await reopenRow.getByRole("button", { name: "发送留言并重开", exact: true }).click();

      await expect(reopenRow.getByText("留言已发送，意见已重开")).toBeVisible({ timeout: 15_000 });
      await expect(statusBadge(reopenRow, "待分拣")).toBeVisible({ timeout: 15_000 });
      await expect(reopenRow.getByText(REPLY_TEXT)).toBeVisible();
      await expect(userPage.locator("body")).not.toContainText(INTERNAL_SECRET);

      cleanUser();
    } finally {
      await userCtx.close();
      await otherCtx.close();
    }
    cleanAdmin();
  });
});
