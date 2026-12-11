// Wave 4 User Portal Reset & Dual-Perspective Sidebar E2E acceptance (2026-12-11 T-0124, spec AP-12..AP-14):
// 1. Dual-perspective sidebar: faceMode=dev omits portal items; faceMode=all [应用门户 | 研发中枢] switcher,
//    route auto-sync + shared route perspective retention + 1280×720 footer non-clipping + 0 button shadow.
// 2. Business domain category (/prod -> /apps filter chips & instant search), de-noised card, and
//    "新建我的工程" direct jump to /dev?project=<newId> with cache priming (plus prod face-bridge jump).
// 3. In-shell immersive stage (/apps?open=<id>), <iframe /> DOM & state zero-reload keep-alive during
//    right-side feedback drawer open/submit/close, "待我回应" catch-the-ball strip & in-place reply reopen,
//    and 430×932 zero horizontal overflow across hall grid, stage toolbar, and open drawer.
import { expect, test } from "@playwright/test";
import { ACCOUNTS } from "./accounts.ts";
import { SKIP_LINKS, canReleaseOnce } from "./deploy-kit.ts";
import {
  appCardOf,
  assertProdBridgeCreateProjectJump,
  assertStageNarrowToggleAndKeepAlive,
  checkNarrowFit,
  createAndDeployPortalProject,
  createGroupAndGrantProjects,
  createPortalUser,
  mainNav,
  mockFaceAndSignIn,
  openSignedInContext,
  perspectiveGroup,
  prodRowOf,
} from "./portal-e2e-kit.ts";
import { recordRequests } from "./servers-kit.ts";
import { signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

const stamp = Date.now().toString(36);

test.describe("Wave 4 应用门户重置与三态双视角侧栏（T-0124）", () => {
  test("三态双视角侧栏：dev 面剔除门户三项、all 面分段切换与共有路由保视角、prod 跨面新建工程与 1280×720 底栏不裁切", async ({
    browser,
    page,
    baseURL,
  }) => {
    const cleanAdmin = watchForMistakes(page);
    await mockFaceAndSignIn(page, "dev", ACCOUNTS.main);
    await expect(perspectiveGroup(page)).toHaveCount(0);
    for (const portalOnly of ["应用大厅", "我的意见", "生产管理台"]) {
      await expect(mainNav(page).getByRole("link", { name: portalOnly, exact: true })).toHaveCount(
        0,
      );
    }
    const devLinks = mainNav(page)
      .locator("div")
      .filter({ has: page.getByText("开发", { exact: true }) })
      .getByRole("link");
    await expect(devLinks.first()).toHaveText("工作台");
    await expect(mainNav(page).getByRole("link", { name: /^控制芯核/ })).toBeVisible();

    const ctx = await browser.newContext(baseURL === undefined ? {} : { baseURL });
    const prodCtx = await browser.newContext(baseURL === undefined ? {} : { baseURL });
    try {
      const allPage = await ctx.newPage();
      const cleanAll = watchForMistakes(allPage);
      await allPage.setViewportSize({ width: 1280, height: 720 });
      await signIn(allPage, ACCOUNTS.main);

      const portalBtn = perspectiveGroup(allPage).getByRole("button", { name: "应用门户" });
      const devBtn = perspectiveGroup(allPage).getByRole("button", { name: "研发中枢" });
      await expect(devBtn).toHaveAttribute("aria-pressed", "true");
      expect(await allPage.evaluate(() => localStorage.getItem("nexus.nav.perspective"))).toBe(
        "dev",
      );
      expect(await portalBtn.evaluate((el) => getComputedStyle(el).boxShadow)).toBe("none");
      expect(await devBtn.evaluate((el) => getComputedStyle(el).boxShadow)).toBe("none");

      const footerBox = await allPage
        .getByRole("button", { name: new RegExp(ACCOUNTS.main.username) })
        .boundingBox();
      expect((footerBox?.y ?? 999) + (footerBox?.height ?? 999)).toBeLessThanOrEqual(720);

      await portalBtn.click();
      await expect(allPage).toHaveURL(/\/apps$/, { timeout: 15_000 });
      await expect(portalBtn).toHaveAttribute("aria-pressed", "true");
      for (const item of [
        "应用大厅",
        "我的意见",
        "生产管理台",
        "人员",
        "用户组",
        "数据地图",
        "设置",
      ]) {
        await expect(mainNav(allPage).getByRole("link", { name: item, exact: true })).toBeVisible();
      }

      await mainNav(allPage).getByRole("link", { name: "人员", exact: true }).click();
      await expect(allPage).toHaveURL(/\/people$/, { timeout: 15_000 });
      await expect(portalBtn).toHaveAttribute("aria-pressed", "true");
      await allPage.reload();
      await expect(portalBtn).toHaveAttribute("aria-pressed", "true");

      await devBtn.click();
      await expect(allPage).toHaveURL(/\/dev/, { timeout: 15_000 });
      await expect(devBtn).toHaveAttribute("aria-pressed", "true");
      cleanAll();

      // prod 面启用跨面桥时显示「新建我的工程」，点击调 POST /api/v1/bridge/sso-tickets (nextPath: "/dev")。
      const prodPage = await prodCtx.newPage();
      const cleanProd = watchForMistakes(prodPage);
      await assertProdBridgeCreateProjectJump(prodPage, ACCOUNTS.other);
      cleanProd();
    } finally {
      await ctx.close();
      await prodCtx.close();
    }
    cleanAdmin();
  });

  test("业务域分组配置与筛选搜索、去工程噪音紧凑卡片，以及新建我的工程直达 /dev?project=<newId>", async ({
    browser,
    page,
    baseURL,
  }) => {
    test.skip(!canReleaseOnce, SKIP_LINKS);
    test.setTimeout(150_000);

    const cleanAdmin = watchForMistakes(page);
    await signIn(page, ACCOUNTS.main);

    const tag = `cat-${stamp}-${String(test.info().retry)}`;
    const user = await createPortalUser(page, `e2e_rcat_${tag.replaceAll("-", "_")}`);
    const salesSlug = `sales-hub-${tag}`;
    const salesTitle = `合同签审中心 ${tag}`;
    const opsTitle = `行政用印台 ${tag}`;

    const sales = await createAndDeployPortalProject(page, salesSlug, salesTitle, `s-${tag}`);
    const ops = await createAndDeployPortalProject(page, `ops-seal-${tag}`, opsTitle, `o-${tag}`);
    await createGroupAndGrantProjects(page, `业务域组-${tag}`, [user.id], [sales.id, ops.id]);

    await page.goto("/prod");
    const salesRow = prodRowOf(page, salesTitle);
    await salesRow.getByRole("button", { name: "编辑入口" }).click();
    const dialog = page.getByRole("dialog", { name: `编辑入口 · ${salesTitle}` });
    await dialog
      .getByRole("group", { name: "业务域分组预设" })
      .getByRole("button", { name: "销售与合同", exact: true })
      .click();
    await expect(dialog.getByLabel("业务域分组", { exact: true })).toHaveValue("销售与合同");
    await dialog.getByLabel("应用简介", { exact: true }).fill("企业合同与回款全生命周期");
    await dialog.getByRole("button", { name: "保存配置", exact: true }).click();
    await expect(salesRow.getByText("销售与合同", { exact: true })).toBeVisible();

    const {
      ctx: userCtx,
      page: userPage,
      clean: cleanUser,
    } = await openSignedInContext(browser, baseURL, user);
    try {
      const userReqs = recordRequests(userPage);
      await userPage.goto("/apps");
      const salesCard = appCardOf(userPage, salesTitle);
      await expect(salesCard).toContainText("销售与合同", { timeout: 15_000 });
      await expect(salesCard).not.toContainText(salesSlug);
      await expect(salesCard).not.toContainText("版本 ");

      const chips = userPage.getByRole("group", { name: "业务域分组筛选" });
      await chips.getByRole("button", { name: "销售与合同", exact: true }).click();
      await expect(salesCard).toBeVisible();
      await expect(appCardOf(userPage, opsTitle)).toHaveCount(0);

      await chips.getByRole("button", { name: "其他/未分组", exact: true }).click();
      await expect(appCardOf(userPage, opsTitle)).toBeVisible();
      await expect(salesCard).toHaveCount(0);

      await chips.getByRole("button", { name: "全部", exact: true }).click();
      await userPage.getByLabel("搜索应用", { exact: true }).fill(salesSlug);
      await expect(salesCard).toBeVisible();
      await expect(appCardOf(userPage, opsTitle)).toHaveCount(0);

      await userPage.getByLabel("搜索应用", { exact: true }).fill("不存在的业务关键字");
      await expect(userPage.getByText("没有匹配当前筛选条件的应用")).toBeVisible();
      await userPage.getByRole("button", { name: "清除筛选", exact: true }).click();
      await expect(salesCard).toBeVisible();
      await checkNarrowFit(userPage);

      const selfTitle = `自建业务小工具 ${tag}`;
      await userPage.getByRole("button", { name: "新建我的工程" }).click();
      const createDlg = userPage.getByRole("dialog", { name: "新建工程" });
      await createDlg.getByLabel("短名", { exact: true }).fill(`my-tool-${tag}`);
      await createDlg.getByLabel("显示名", { exact: true }).fill(selfTitle);
      await createDlg.getByRole("button", { name: "创建", exact: true }).click();

      await expect(userPage).toHaveURL(/\/dev\?project=[0-9a-f-]{36}$/, { timeout: 30_000 });
      await expect(
        perspectiveGroup(userPage).getByRole("button", { name: "研发中枢" }),
      ).toHaveAttribute("aria-pressed", "true");
      await expect(userPage.getByRole("region", { name: "选中工程抬头" })).toContainText(
        selfTitle,
        { timeout: 15_000 },
      );
      expect(
        userReqs.filter((r) => /\/api\/v1\/(feedback\/counts|cybernetics)/.test(r.url)),
      ).toEqual([]);
      cleanUser();
    } finally {
      await userCtx.close();
    }
    cleanAdmin();
  });

  test("壳内沉浸舞台、<iframe /> 抽屉互动零重载保活、待我回应提醒条原位回复闭环与 430×932 窄屏适配", async ({
    browser,
    page,
    baseURL,
  }) => {
    test.skip(!canReleaseOnce, SKIP_LINKS);
    test.setTimeout(180_000);

    const cleanAdmin = watchForMistakes(page);
    await signIn(page, ACCOUNTS.main);

    const tag = `stg-${stamp}-${String(test.info().retry)}`;
    const replyUser = await createPortalUser(page, `e2e_rrep_${tag.replaceAll("-", "_")}`);
    const stageUser = await createPortalUser(page, `e2e_rstg_${tag.replaceAll("-", "_")}`);
    const stageSubpath = `stage-app-${tag}`;
    const stageTitle = `沉浸工作台应用 ${tag}`;

    const replyHandle = await openSignedInContext(browser, baseURL, replyUser);
    const stageHandle = await openSignedInContext(browser, baseURL, stageUser);
    try {
      const appProj = await createAndDeployPortalProject(page, stageSubpath, stageTitle, tag);
      await createGroupAndGrantProjects(
        page,
        `舞台组-${tag}`,
        [replyUser.id, stageUser.id],
        [appProj.id],
      );

      const createdFb = await replyHandle.page.request.post("/api/v1/feedback", {
        data: { projectId: appProj.id, type: "bug", text: `待追问意见 ${tag}` },
      });
      expect(createdFb.status()).toBe(201);
      const submittedAt = Date.now();
      const fbId = ((await createdFb.json()) as { item: { id: string } }).item.id;
      const internalNote = `INTERNAL_ONLY_${tag}`;
      const questionPrompt = `管理员追问 ${tag}：请补充导出所选的月份范围`;
      await page.request.post(`/api/v1/feedback/${fbId}/note`, { data: { text: internalNote } });
      await page.request.post(`/api/v1/feedback/${fbId}/question`, {
        data: { text: questionPrompt },
      });

      const { page: sPage } = stageHandle;
      await assertStageNarrowToggleAndKeepAlive(sPage, appProj.id, stageSubpath, stageTitle, tag);

      await sPage.goto("/apps?open=00000000-0000-4000-8000-000000000000");
      await expect(sPage.getByText("找不到该应用，或你当前没有访问权限")).toBeVisible();
      await sPage.getByRole("button", { name: "返回应用大厅" }).click();
      await expect(sPage).toHaveURL(/\/apps$/, { timeout: 15_000 });

      const { page: rPage } = replyHandle;
      await rPage.goto("/apps");
      const strip = rPage.getByRole("region", { name: "待我回应提醒" });
      await expect(strip).toContainText(questionPrompt, { timeout: 15_000 });
      await strip.getByRole("button", { name: "立即回应", exact: true }).click();

      const replyDrawer = rPage.getByRole("dialog", { name: "意见与追问互动" });
      await expect(replyDrawer).toContainText(questionPrompt);
      await expect(rPage.locator("body")).not.toContainText(internalNote);

      const waitMs = submittedAt + 60_500 - Date.now();
      if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));

      await replyDrawer.getByLabel("追加留言", { exact: true }).fill(`补充月份 2026-11 ${tag}`);
      await replyDrawer.getByRole("button", { name: "发送留言并重开", exact: true }).click();
      await expect(replyDrawer.getByText("留言已发送，意见已重开")).toBeVisible({
        timeout: 15_000,
      });
      await replyDrawer.getByRole("button", { name: "关闭", exact: true }).last().click();
      await expect(rPage.getByRole("region", { name: "待我回应提醒" })).toHaveCount(0);
    } finally {
      replyHandle.clean();
      stageHandle.clean();
      await replyHandle.ctx.close();
      await stageHandle.ctx.close();
    }
    cleanAdmin();
  });
});
