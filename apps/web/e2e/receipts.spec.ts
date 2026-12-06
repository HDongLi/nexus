// Receipts inbox end-to-end walkthrough (2026-12-06, T-0098, design 13「端到端」, spec A-80..A-90).
// Covers:
// 1. Fake assistant submits 3 receipts: done+FAKE_TEXT, blocked+FAKE_ASK, platform(FAKE_PLATFORM)
// 2. Sidebar badge shows sum (3); left column has 2 (asks + full text expandable), right has 1
// 3. Left「全部已读」clears left unread with ZERO network requests, right stays 1; reload persists
// 4. Fresh browser context for colleague starts at latest (0 unread badge) while all rows remain visible
// 5. e2e_other cannot see the project's receipts
// 6. 500 on poll shows「拉取失败」while preserving existing rows
// 7. Deleting the project shows「工程已删除」without a project link for admin (A-83)
import { expect, test } from "@playwright/test";
import { ACCOUNTS } from "./accounts.ts";
import { ensureProject } from "./deploy-kit.ts";
import {
  discardSandboxByTask,
  ensureColleague,
  openReceipts,
  platformColumn,
  receiptsNav,
  submitFakeReceipt,
  userColumn,
} from "./receipts-kit.ts";
import { expectFitsHorizontally, recordRequests } from "./servers-kit.ts";
import { signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

const stamp = Date.now().toString(36);

test.describe.serial("回执收件箱走查（A-80..A-90）", () => {
  const slug = `e2e-rcpt-${stamp}`;
  const title = `回执演示 ${stamp}`;
  let projectId = "";

  test("1. 交三份回执、徽标与双栏展开、全部已读零请求且刷新保留", async ({
    browser,
    page,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const cleanAdmin = watchForMistakes(page);
    await signIn(page, ACCOUNTS.main);

    const project = await ensureProject(page, slug, title);
    projectId = project.id;

    // 并行跑整套 E2E 时，queue.spec.ts 等用例也会给管理员产生回执（2026-12-06 Linux CI 实弹：徽标读到 4）。
    // 建一个只看得见本工程的专属账号来跑本段，确保两栏和徽标数字只统计本工程这 3 份回执、不受并行用例干扰。
    const actor = `rcpt_act_${stamp}`;
    const actorPw = "actor-pass-1";
    await ensureColleague(page, actor, actorPw, `rcpt-act-grp-${stamp}`, projectId);
    cleanAdmin();

    const ctxOptions = baseURL === undefined ? {} : { baseURL };
    const ctx = await browser.newContext(ctxOptions);
    const p = await ctx.newPage();
    const clean = watchForMistakes(p);
    try {
      await signIn(p, { username: actor, password: actorPw });

      // 先把这一轮登录的基线游标建好（此时本测试的三份回执还没交）。
      await openReceipts(p);
      await expect(userColumn(p)).toBeVisible();
      await expect(platformColumn(p)).toBeVisible();

      // 交三份回执：done+全文（交完后废弃沙盒释放配额，顺带验「沙盒已废弃」）、blocked+ask、platform。
      await submitFakeReceipt(p, title, `done-${stamp}`, "FAKE_TEXT", "user");
      await discardSandboxByTask(p, projectId, `done-${stamp}`);
      await submitFakeReceipt(p, title, `blk-${stamp}`, "FAKE_BLOCKED FAKE_ASK", "user");
      await submitFakeReceipt(p, title, `plat-${stamp}`, "FAKE_PLATFORM", "platform");

      // 打开回执页：两栏各自到齐、侧栏徽标显示两栏未读之和 3。
      await openReceipts(p);
      await expect(receiptsNav(p)).toContainText("3", { timeout: 15_000 });

      const left = userColumn(p);
      const right = platformColumn(p);
      await expect(left).toContainText("未读 2");
      await expect(right).toContainText("未读 1");
      await expect(left).toContainText("沙盒已废弃");
      await expect(left).toContainText(`blk-${stamp}`);
      await expect(right).toContainText(`plat-${stamp}`);

      // 验受阻行：有 1 件事要裁决，点开看标题和选项（A-82）。
      const askBtn = left.getByRole("button", { name: /有 1 件事要裁决/ }).first();
      await expect(askBtn).toBeVisible();
      await askBtn.click();
      await expect(left).toContainText("下一步怎么走");
      await expect(left).toContainText("按原计划继续");

      // 验全文行：点开看假助手附的全文（FAKE_TEXT）。
      const fullTextBtn = left.getByRole("button", { name: "全文" }).first();
      await expect(fullTextBtn).toBeVisible();
      await fullTextBtn.click();
      await expect(left).toContainText("假助手附的一段全文");

      // 点左栏「全部已读」：左栏清零，右栏和侧栏徽标剩 1，且全程零回执请求（A-86）。
      const sent = recordRequests(p);
      const beforeCount = sent.length;
      await left.getByRole("button", { name: "全部已读" }).click();
      await expect(left).toContainText("未读 0");
      await expect(right).toContainText("未读 1");
      await expect(receiptsNav(p)).toContainText("1");
      const receiptCalls = sent
        .slice(beforeCount)
        .filter((item) => item.url.includes("/api/v1/receipts"));
      expect(receiptCalls).toEqual([]);

      // 刷新页面后游标保留：左栏仍 0，右栏仍 1。
      await p.reload();
      await expect(userColumn(p)).toContainText("未读 0", { timeout: 15_000 });
      await expect(platformColumn(p)).toContainText("未读 1");
      await expect(receiptsNav(p)).toContainText("1");

      // 窄屏（< 768px）两栏上下排、无横向溢出（先等侧栏抽屉异步滑出窗口左边再量，避免量在半路）。
      await p.setViewportSize({ width: 430, height: 840 });
      await expect
        .poll(async () => (await p.locator("aside").first().boundingBox())?.x ?? 0, {
          timeout: 10_000,
        })
        .toBeLessThanOrEqual(-240);
      await expectFitsHorizontally(p);
      clean();
    } finally {
      await ctx.close();
    }
  });

  test("2. 另一账号首开以最新为起点、e2e_other 看不到、500 保留已有行、删工程后显示工程已删除", async ({
    browser,
    page,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const clean = watchForMistakes(page);
    await signIn(page, ACCOUNTS.main);

    // 建一个看得见本工程的普通同事：干净浏览器上下文首次打开，徽标不显示 3（起点是最新一条），行仍翻得到（A-84、A-85）。
    const colleague = `rcpt_col_${stamp}`;
    const colleaguePw = "colleague-pass-1";
    await ensureColleague(page, colleague, colleaguePw, `rcpt-grp-${stamp}`, projectId);

    const ctxOptions = baseURL === undefined ? {} : { baseURL };
    const ctx1 = await browser.newContext(ctxOptions);
    const p1 = await ctx1.newPage();
    const clean1 = watchForMistakes(p1);
    await signIn(p1, { username: colleague, password: colleaguePw });
    await openReceipts(p1);
    await expect(userColumn(p1)).toContainText("未读 0", { timeout: 15_000 });
    await expect(userColumn(p1)).toContainText(title);
    await expect(receiptsNav(p1)).not.toContainText("3");
    clean1();
    await ctx1.close();

    // e2e_other 看不见本工程，两栏里都没有本工程的回执。
    const ctx2 = await browser.newContext(ctxOptions);
    const p2 = await ctx2.newPage();
    const clean2 = watchForMistakes(p2);
    await signIn(p2, ACCOUNTS.other);
    await openReceipts(p2);
    await expect(userColumn(p2)).not.toContainText(title);
    await expect(platformColumn(p2)).not.toContainText(title);
    clean2();
    await ctx2.close();

    // 废弃所有在役沙盒并停掉会话后删掉工程 -> 管理员在回执页看到「工程已删除」（A-83）。
    const sbsRes = await page.request.get(`/api/v1/projects/${projectId}/sandboxes`);
    expect(sbsRes.status()).toBe(200);
    const sbs = ((await sbsRes.json()) as { sandboxes: Array<{ id: string }> }).sandboxes;
    for (const sb of sbs) {
      await page.request.post(`/api/v1/projects/${projectId}/sandboxes/${sb.id}/discard`, {
        data: { force: true },
      });
    }
    const sessRes = await page.request.get(`/api/v1/projects/${projectId}/sessions`);
    expect(sessRes.status()).toBe(200);
    const sessions = ((await sessRes.json()) as { sessions: Array<{ id: string; status: string }> })
      .sessions;
    for (const session of sessions) {
      if (session.status !== "stopped") {
        await page.request.post(`/api/v1/projects/${projectId}/sessions/${session.id}/stop`);
      }
    }
    const deleted = await page.request.delete(`/api/v1/projects/${projectId}`);
    expect(deleted.status()).toBe(200);

    await openReceipts(page);
    await expect(userColumn(page)).toContainText("工程已删除", { timeout: 15_000 });
    await expect(userColumn(page).getByRole("link", { name: "工程已删除" })).toHaveCount(0);

    // 拦一次 500：出现「拉取失败」，已经画出来的行不清（A-87）。
    let intercepted = false;
    await page.route("**/api/v1/receipts*", async (route) => {
      if (!intercepted && route.request().method() === "GET") {
        intercepted = true;
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({
            error: { code: "internal_error", message: "模拟拉取失败", requestId: "req-rcpt-500" },
          }),
        });
        return;
      }
      await route.continue();
    });
    // 触发一次 visibilitychange 立即重取，不用干等 30 秒。
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await expect(page.getByText("拉取失败").first()).toBeVisible({ timeout: 15_000 });
    await expect(userColumn(page)).toContainText("工程已删除");
    clean();
  });
});
