// Dual-instance Prod ⇄ Dev cross-face bridge E2E (2026-12-10 T-0118, Slice 2B-FE):
// Isolated Prod (NEXUS_FACE_MODE=prod, localhost) + Dev (NEXUS_FACE_MODE=dev, 127.0.0.1) stacks.
// Covers public /bridge/login gate, Prod jump + 403 inline Notice, synced user badges & collaborator grant,
// first-frame #ticket scrubbing, replay recovery card, cross-face feedback triage & writeback, 430×932 fit.
import { expect, test, type BrowserContext, type Page, type Route } from "@playwright/test";
import {
  BRIDGE_NODE_ID,
  BRIDGE_PASS,
  DEV_PROJECT_TITLE,
  PROD_PROJECT_SLUG,
  PROD_PROJECT_TITLE,
  assertNarrow430x932,
  startDualBridgeCluster,
} from "./cross-face-bridge-kit.ts";
import { fillLoginForm } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

async function signInAt(page: Page, origin: string, username: string): Promise<void> {
  await page.goto(`${origin}/login`);
  await fillLoginForm(page, { username, password: BRIDGE_PASS });
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await page.waitForURL((url) => url.pathname !== "/login", { timeout: 15_000 });
}

test.describe("跨面协同桥端到端（Prod ⇄ Dev 双独立实例）", () => {
  test("单点换票免密跳转与首帧 #ticket 擦除、重放恢复卡、同步来源标签赋权、跨面意见分拣完结回写及 430×932 适配", async ({
    browser,
    baseURL,
  }) => {
    test.setTimeout(240_000);
    if (baseURL === undefined) throw new Error("缺少 Playwright baseURL");
    const cluster = await startDualBridgeCluster(baseURL);
    const { prodWebOrigin, devWebOrigin, prodProjectId } = cluster;

    const contexts: Array<{ ctx: BrowserContext; clean: () => void }> = [];
    const openCleanPage = async (): Promise<Page> => {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const p = await ctx.newPage();
      const clean = watchForMistakes(p);
      contexts.push({ ctx, clean });
      return p;
    };

    try {
      // ---- 1. 未登录直达 /bridge/login：不被重定向到 /login、隐藏侧栏、缺失票据展示语义恢复卡 ----
      const anonPage = await openCleanPage();
      await anonPage.goto(`${devWebOrigin}/bridge/login`);
      expect(new URL(anonPage.url()).pathname).toBe("/bridge/login");
      await expect(anonPage.locator("aside")).toHaveCount(0);
      await expect(
        anonPage.getByRole("heading", { level: 1, name: "跨面免密登录未完成" }),
      ).toBeVisible({ timeout: 15_000 });
      await expect(anonPage.getByRole("alert")).toContainText("未检测到有效的单点登录票据");
      await expect(anonPage.getByRole("link", { name: "前往登录页" })).toBeVisible();
      await assertNarrow430x932(anonPage, false);

      // ---- 2. Prod 同名冲突账号点「开发者工作台」：空白新标签自动关闭，403 bridge_account_conflict 在侧栏常显提示 ----
      const conflictPage = await openCleanPage();
      await signInAt(conflictPage, prodWebOrigin, "conflict_local");
      await expect(conflictPage).toHaveURL(`${prodWebOrigin}/apps`);
      await expect(
        conflictPage.locator("aside").getByRole("button", { name: "开发者工作台", exact: true }),
      ).toBeVisible({ timeout: 15_000 });

      await conflictPage.getByRole("button", { name: /conflict_local/ }).click();
      const accountMenu = conflictPage.getByRole("menu", { name: "账号菜单" });
      await expect(accountMenu.getByRole("menuitem", { name: "开发者工作台" })).toBeVisible();
      const conflictPopupPromise = conflictPage.context().waitForEvent("page");
      await accountMenu.getByRole("menuitem", { name: "开发者工作台" }).click();
      const conflictPopup = await conflictPopupPromise;
      await expect.poll(() => conflictPopup.isClosed(), { timeout: 15_000 }).toBe(true);
      expect(conflictPage.context().pages()).toEqual([conflictPage]);

      const sidebarAlert = conflictPage.locator("aside").getByRole("alert");
      await expect(sidebarAlert).toContainText("同名账号冲突，已拒绝免密跳转", {
        timeout: 15_000,
      });
      await expect(sidebarAlert).toContainText("请求号 ");
      expect(new URL(conflictPage.url()).origin).toBe(prodWebOrigin);
      await assertNarrow430x932(conflictPage, true);

      // ---- 3. Prod 新建用户 alice → 异步无口令同步至 Dev → /people 与 ProjectTeamDrawer 展示来源并赋权 ----
      const prodAdminPage = await openCleanPage();
      await signInAt(prodAdminPage, prodWebOrigin, "prodadmin");
      const aliceUsername = "alice_bridge";
      const aliceDisplay = "跨面研发甲";
      const madeAlice = await prodAdminPage.request.post(`${prodWebOrigin}/api/v1/users`, {
        data: { username: aliceUsername, displayName: aliceDisplay, password: BRIDGE_PASS },
      });
      expect(madeAlice.status()).toBe(201);
      const prodAliceId = ((await madeAlice.json()) as { account: { id: string } }).account.id;

      const grantProdAccess = await prodAdminPage.request.put(
        `${prodWebOrigin}/api/v1/projects/${prodProjectId}/access`,
        { data: { groupIds: [], userIds: [prodAliceId] } },
      );
      expect(grantProdAccess.status()).toBe(200);

      const devAdminPage = await openCleanPage();
      await signInAt(devAdminPage, devWebOrigin, "devchief");
      const createdDevProj = await devAdminPage.request.post(`${devWebOrigin}/api/v1/projects`, {
        data: { slug: PROD_PROJECT_SLUG, displayName: DEV_PROJECT_TITLE },
      });
      expect(createdDevProj.status()).toBe(201);
      const devProjectId = ((await createdDevProj.json()) as { project: { id: string } }).project
        .id;

      await devAdminPage.goto(`${devWebOrigin}/people`);
      const syncedBadgeText = `同步自 ${BRIDGE_NODE_ID}`;
      await expect
        .poll(
          async () => {
            await devAdminPage.getByRole("button", { name: "刷新", exact: true }).click();
            return devAdminPage
              .getByRole("list", { name: "人员清单" })
              .locator("li")
              .filter({ hasText: aliceUsername })
              .getByText(syncedBadgeText)
              .count();
          },
          { timeout: 20_000 },
        )
        .toBe(1);
      await assertNarrow430x932(devAdminPage, true);

      await devAdminPage.goto(`${devWebOrigin}/dev?project=${devProjectId}`);
      await devAdminPage
        .getByRole("region", { name: "选中工程抬头" })
        .getByRole("button", { name: "协作与权限" })
        .click();
      const teamDrawer = devAdminPage.getByRole("dialog", {
        name: `协作与权限 · ${DEV_PROJECT_TITLE}`,
      });
      await teamDrawer.getByLabel("搜索研发协作者").fill(aliceUsername);
      const aliceCandidateRow = teamDrawer
        .getByRole("list", { name: "研发协作者选人清单" })
        .locator("li")
        .filter({ hasText: aliceUsername });
      await expect(aliceCandidateRow.getByText(syncedBadgeText)).toBeVisible();
      await aliceCandidateRow.getByRole("button", { name: "添加", exact: true }).click();
      await teamDrawer.getByRole("button", { name: "保存协作者", exact: true }).click();
      await expect(teamDrawer.getByText("研发协作者已保存")).toBeVisible({ timeout: 15_000 });
      await assertNarrow430x932(devAdminPage, true);
      await teamDrawer.getByRole("button", { name: "关闭", exact: true }).last().click();

      // ---- 4. alice 在 Prod 提跨面意见，再点侧栏「开发者工作台」新开标签页验证首帧 #ticket 剥离、免密进 /dev 与重放拒绝 ----
      const alicePage = await openCleanPage();
      await signInAt(alicePage, prodWebOrigin, aliceUsername);

      await alicePage.goto(`${prodWebOrigin}/my-feedback`);
      const feedbackText = "跨面意见走查：账单导出 CSV 表头缺少币种列";
      await alicePage.getByLabel("工程", { exact: true }).selectOption(prodProjectId);
      await alicePage.getByLabel("类型", { exact: true }).selectOption("bug");
      await alicePage.getByLabel("意见内容", { exact: true }).fill(feedbackText);
      await alicePage.getByRole("button", { name: "提交意见", exact: true }).click();
      await expect(alicePage.getByText("意见已提交")).toBeVisible({ timeout: 15_000 });

      let issuedRedirectUrl = "";
      await alicePage
        .context()
        .route(`${prodWebOrigin}/api/v1/bridge/sso-tickets`, async (route) => {
          const res = await route.fetch();
          expect(res.status()).toBe(201);
          issuedRedirectUrl = ((await res.json()) as { redirectUrl: string }).redirectUrl;
          await route.fulfill({ response: res });
        });
      let heldExchange: Route | undefined;
      await alicePage.context().route(`${devWebOrigin}/api/v1/bridge/sso-exchange`, (route) => {
        heldExchange = route;
      });
      const devTabPromise = alicePage.context().waitForEvent("page");
      await alicePage
        .locator("aside")
        .getByRole("button", { name: "开发者工作台", exact: true })
        .click();
      const devTab = await devTabPromise;
      const cleanDevTab = watchForMistakes(devTab);

      // 等待新开标签页首帧触发 sso-exchange，此时请求尚挂起：验证 opener 已切断、#ticket 已被 replaceState 同步擦除且侧栏隐藏！
      await expect.poll(() => heldExchange !== undefined, { timeout: 15_000 }).toBe(true);
      expect(issuedRedirectUrl).toContain(`${devWebOrigin}/bridge/login#ticket=nx_sso_`);
      const locationDuringExchange = await devTab.evaluate(() => ({
        origin: window.location.origin,
        pathname: window.location.pathname,
        hash: window.location.hash,
        search: window.location.search,
        hasOpener: window.opener !== null,
      }));
      expect(locationDuringExchange).toEqual({
        origin: devWebOrigin,
        pathname: "/bridge/login",
        hash: "",
        search: "",
        hasOpener: false,
      });
      await expect(devTab.locator("aside")).toHaveCount(0);
      await expect(
        devTab.getByRole("heading", { level: 1, name: "正在进入研发工作台" }),
      ).toBeVisible();

      await alicePage.context().unroute(`${devWebOrigin}/api/v1/bridge/sso-exchange`);
      await heldExchange?.continue();

      await expect(devTab).toHaveURL(`${devWebOrigin}/dev`, { timeout: 15_000 });
      await expect(devTab.locator("aside")).toContainText("nexus · 开发者");
      const devFocusHeader = devTab.getByRole("region", { name: "选中工程抬头" });
      await expect(devFocusHeader).toContainText(DEV_PROJECT_TITLE, { timeout: 15_000 });
      await expect(devFocusHeader.getByText("协作者", { exact: true })).toBeVisible();
      cleanDevTab();

      // 重放同一张一次性票据：首帧同样擦除 hash，接口回 401 bridge_ticket_invalid 并展示语义化恢复卡片。
      const replayPage = await openCleanPage();
      await replayPage.goto(issuedRedirectUrl);
      await expect(
        replayPage.getByRole("heading", { level: 1, name: "跨面免密登录未完成" }),
      ).toBeVisible({ timeout: 15_000 });
      expect(await replayPage.evaluate(() => window.location.hash)).toBe("");
      await expect(replayPage.locator("aside")).toHaveCount(0);
      await expect(replayPage.getByRole("alert")).toContainText("单点登录票据已失效");
      await replayPage.getByRole("link", { name: "前往登录页" }).click();
      await expect(replayPage).toHaveURL(`${devWebOrigin}/login?next=%2Fdev`, { timeout: 15_000 });

      // ---- 5. Dev /feedback 按 sourceNode 筛选与徽标、写 internal 备注并入队 FAKE_COMMIT → Prod /my-feedback 回写查看 ----
      const localOnlyText = "研发本机自提意见：升级构建缓存策略";
      const madeLocalFb = await devAdminPage.request.post(`${devWebOrigin}/api/v1/feedback`, {
        data: { projectId: devProjectId, type: "idea", text: localOnlyText },
      });
      expect(madeLocalFb.status()).toBe(201);

      await devAdminPage.goto(`${devWebOrigin}/feedback`);
      const feedbackList = devAdminPage.getByRole("list", { name: "意见清单" });
      await expect
        .poll(
          async () => {
            await devAdminPage.getByRole("button", { name: "刷新", exact: true }).click();
            return feedbackList.locator("li").filter({ hasText: feedbackText }).count();
          },
          { timeout: 20_000 },
        )
        .toBe(1);

      await devAdminPage.getByLabel("来源节点", { exact: true }).selectOption("local");
      await expect(feedbackList.locator("li").filter({ hasText: localOnlyText })).toBeVisible();
      await expect(feedbackList.locator("li").filter({ hasText: feedbackText })).toHaveCount(0);

      await devAdminPage.getByLabel("来源节点", { exact: true }).selectOption(BRIDGE_NODE_ID);
      const remoteRow = feedbackList.locator("li").filter({ hasText: feedbackText });
      await expect(remoteRow).toBeVisible({ timeout: 15_000 });
      await expect(feedbackList.locator("li").filter({ hasText: localOnlyText })).toHaveCount(0);
      await expect(remoteRow.getByText(`来源 ${BRIDGE_NODE_ID}`).first()).toBeVisible();

      await remoteRow.locator(":scope > button[aria-expanded]").click();
      const internalSecret = "INTERNAL_DEV_ONLY_NOTE_9981";
      await remoteRow.getByLabel("内部备注", { exact: true }).fill(internalSecret);
      await remoteRow.getByRole("button", { name: "记备注", exact: true }).click();
      await expect(remoteRow.getByText(internalSecret)).toBeVisible({ timeout: 15_000 });

      await remoteRow.getByLabel("任务说明").fill("FAKE_COMMIT 补齐账单导出 CSV 币种表头列");
      await remoteRow.getByRole("button", { name: "接受进队列", exact: true }).click();
      await remoteRow.getByRole("button", { name: "再点一次接受" }).click();
      await expect(remoteRow.getByText("已进队列", { exact: true })).toBeVisible({
        timeout: 15_000,
      });
      await assertNarrow430x932(devAdminPage, true);

      // 等待假助手完成提交并经 Dev outbox 回写源 Prod，随后在 Prod /my-feedback 展开行核验公开记录与 mergeCommit。
      await alicePage.goto(`${prodWebOrigin}/my-feedback`);
      const myFeedbackRow = alicePage
        .getByRole("list", { name: "我的意见清单" })
        .locator("li")
        .filter({ hasText: feedbackText });
      await expect
        .poll(
          async () => {
            await alicePage.getByRole("button", { name: "刷新", exact: true }).click();
            return myFeedbackRow
              .locator(":scope > button[aria-expanded]")
              .getByText("完结", { exact: true })
              .count();
          },
          { timeout: 60_000 },
        )
        .toBe(1);

      await myFeedbackRow.locator(":scope > button[aria-expanded]").click();
      await expect(myFeedbackRow.getByText("研发工作台协同处理")).toBeVisible();
      await expect(myFeedbackRow.getByText("跨面回写")).toBeVisible();
      await expect(myFeedbackRow.getByText("研发工作台", { exact: true })).toBeVisible();
      await expect(myFeedbackRow.getByText(/已接受，已进入工程/)).toBeVisible();
      await expect(myFeedbackRow.getByText(/改动已合入（提交 [0-9a-f]{7}）/)).toBeVisible();
      const commitCode = myFeedbackRow.locator("code[title]").filter({ hasText: /^[0-9a-f]{8}$/ });
      await expect(commitCode).toBeVisible();
      expect(await commitCode.getAttribute("title")).toMatch(/^[0-9a-f]{40}$/);
      await expect(alicePage.locator("body")).not.toContainText(internalSecret);
      await expect(myFeedbackRow).toContainText(PROD_PROJECT_TITLE);
      await assertNarrow430x932(alicePage, true);
    } finally {
      for (const item of contexts) {
        item.clean();
        await item.ctx.close();
      }
      await cluster.stop();
    }
  });
});
