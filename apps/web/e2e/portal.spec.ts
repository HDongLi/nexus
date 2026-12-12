// Portal end-to-end walkthrough (2026-12-07 W2-P2-FE; 2026-12-11 T-0124 Wave 4 updated, spec AP-12..AP-14):
// Covers: /prod zero-group warning + entry editing + 409 conflict + unpublish/two-step reset +
// backup ops slot + non-admin AdminRequired with zero admin requests; /apps compact card rendering +
// in-shell stage link & secondary external link + admin as-user preview cookie (nx_as_user=1) +
// forbidden=1 banner + right-side feedback drawer pre-selection & /my-feedback?projectId= link +
// 500 refresh error preservation with requestId; faceMode="prod" root redirect & sidebar; 430px fit.
import { expect, test } from "@playwright/test";
import { ACCOUNTS } from "./accounts.ts";
import { SKIP_LINKS, canReleaseOnce, ensureProject } from "./deploy-kit.ts";
import {
  appCardOf,
  assertAppsRefresh500PreservesCard,
  checkNarrowFit,
  createAndDeployPortalProject,
  createGroupAndGrantProjects,
  createPortalUser,
  mainNav,
  mockFaceAndSignIn,
  openSignedInContext,
  prodRowOf,
  workspaceLaunchersRegion,
} from "./portal-e2e-kit.ts";
import { recordRequests } from "./servers-kit.ts";
import { signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

const stamp = Date.now().toString(36);

test.describe("应用大厅（/apps）与生产管理台（/prod）", () => {
  test("部署上线、零组告警、入口编辑与两步重置、大厅预览、抽屉意见预选、非管理员挡板、500 保列表与 430px 适配", async ({
    browser,
    page,
    baseURL,
  }) => {
    test.skip(!canReleaseOnce, SKIP_LINKS);
    test.setTimeout(150_000);

    const cleanAdmin = watchForMistakes(page);
    await signIn(page, ACCOUNTS.main);

    const retry = String(test.info().retry);
    const tag = `${stamp}-${retry}`;
    const alphaSlug = `portal-alpha-${tag}`;
    const alphaTitle = `大厅应用 ${tag}`;
    const betaTitle = `未部署应用 ${tag}`;
    const customSubpath = `portal-entry-${tag}`;
    const customDesc = `生产应用实时同步简介 ${tag}`;
    const finalDesc = `普通用户可见大厅简介 ${tag}`;

    const user = await createPortalUser(page, `e2e_portal_${stamp}_${retry}`);
    const groupId = await createGroupAndGrantProjects(page, `门户测试组-${tag}`, [user.id], []);
    const alpha = await createAndDeployPortalProject(page, alphaSlug, alphaTitle, tag);
    await ensureProject(page, `portal-beta-${tag}`, betaTitle);

    // 2. 管理员默认落门户 /apps（主导航严格仅 2 项，工作区入口提供「服务器控制台」_blank 跳板），再进入 /prod 控制台。
    await expect(page).toHaveURL(/\/apps$/);
    await expect(mainNav(page).getByRole("link")).toHaveText(["应用大厅", "我的意见"]);
    const prodLauncher = workspaceLaunchersRegion(page).getByRole("link", {
      name: "服务器控制台",
      exact: true,
    });
    await expect(prodLauncher).toHaveAttribute("href", "/prod");
    await expect(prodLauncher).toHaveAttribute("target", "_blank");
    await page.goto("/prod");
    await expect(page.getByRole("heading", { level: 1, name: "生产管理台" })).toBeVisible({
      timeout: 15_000,
    });
    const shortcuts = page.getByRole("navigation", { name: "生产管理快捷导航" });
    for (const label of ["人员与并号", "用户组授权", "意见分拣", "数据地图", "平台设置"]) {
      await expect(shortcuts.getByRole("link", { name: new RegExp(label) })).toBeVisible();
    }
    await expect(
      page.getByRole("region", { name: "备份运维" }).getByRole("button", {
        name: /立即备份全部|备份进行中…/,
      }),
    ).toBeVisible({ timeout: 15_000 });

    const alphaRow = prodRowOf(page, alphaTitle);
    await expect(alphaRow.getByText("零组授权（普通用户不可见）")).toBeVisible({ timeout: 15_000 });
    await expect(alphaRow).toContainText(`/${alphaSlug}/`);
    const betaRow = prodRowOf(page, betaTitle);
    await expect(betaRow.getByText("未部署", { exact: true })).toBeVisible();

    // 3. 编辑 alpha 入口：先验公网明文 http 拦截，再保存自定义子路径/图标/简介/排序。
    await alphaRow.getByRole("button", { name: "编辑入口" }).click();
    const editDialog = page.getByRole("dialog", { name: `编辑入口 · ${alphaTitle}` });
    await editDialog.getByLabel("入口模式", { exact: true }).selectOption("external");
    await editDialog.getByLabel("外部链接地址", { exact: true }).fill("http://app.example.com/");
    await editDialog.getByRole("button", { name: "保存配置", exact: true }).click();
    await expect(editDialog.getByText(/公网地址必须使用 https:\/\//)).toBeVisible();

    await editDialog.getByLabel("入口模式", { exact: true }).selectOption("subpath");
    await editDialog.getByLabel("自定义子路径", { exact: true }).fill(customSubpath);
    await editDialog.getByLabel("应用图标", { exact: true }).selectOption("sparkles");
    await editDialog.getByLabel("应用简介", { exact: true }).fill(customDesc);
    await editDialog.getByLabel("排序权重", { exact: true }).fill("-5");
    await editDialog.getByRole("button", { name: "保存配置", exact: true }).click();
    await expect(editDialog).toBeHidden({ timeout: 15_000 });
    await expect(alphaRow).toContainText(`/${customSubpath}/`);
    await expect(alphaRow).toContainText("排序 -5");

    // 4. 在 beta 复用相同子路径触发真实 409 portal_subpath_taken，常显于对话框内。
    await betaRow.getByRole("button", { name: "编辑入口" }).click();
    const betaDialog = page.getByRole("dialog", { name: `编辑入口 · ${betaTitle}` });
    await betaDialog.getByLabel("自定义子路径", { exact: true }).fill(customSubpath);
    await betaDialog.getByRole("button", { name: "保存配置", exact: true }).click();
    await expect(betaDialog.getByRole("alert")).toContainText("子路径已被占用", {
      timeout: 15_000,
    });
    await betaDialog.getByRole("button", { name: "取消", exact: true }).click();

    // 5. 授权 alpha 给测试组并刷新 /prod：零组授权告警消失；验证 /prod 430px 窄屏适配。
    expect(
      (
        await page.request.put(`/api/v1/groups/${groupId}/projects`, {
          data: { projectIds: [alpha.id] },
        })
      ).status(),
    ).toBe(200);
    await page.getByRole("button", { name: "刷新", exact: true }).click();
    await expect(alphaRow.getByText("零组授权（普通用户不可见）")).toHaveCount(0, {
      timeout: 15_000,
    });
    await checkNarrowFit(page);

    // 6. 管理员进 /apps：核对紧凑卡片（主打开壳内 ?open=，外链为次要图标）、nx_as_user=1 预览与 forbidden=1。
    await expect(
      workspaceLaunchersRegion(page).getByRole("link", { name: "应用门户", exact: true }),
    ).toHaveAttribute("href", "/apps");
    await page.goto("/apps");
    const adminCard = appCardOf(page, alphaTitle);
    await expect(adminCard).toBeVisible({ timeout: 15_000 });
    await expect(adminCard).toContainText(customDesc);
    await expect(adminCard).not.toContainText(alphaSlug);
    await expect(adminCard.getByRole("link", { name: "打开应用" })).toHaveAttribute(
      "href",
      `/apps?open=${alpha.id}`,
    );
    const extLink = adminCard.getByRole("link", { name: "新标签打开" });
    await expect(extLink).toHaveAttribute("href", `/${customSubpath}/`);
    await expect(extLink).toHaveAttribute("target", "_blank");
    await expect(appCardOf(page, betaTitle)).toHaveCount(0);

    await page.getByRole("button", { name: "普通用户视角预览" }).click();
    await expect(page.getByText("当前正以普通用户视角预览托管应用")).toBeVisible();
    expect(await page.evaluate(() => document.cookie)).toContain("nx_as_user=1");
    await page.reload();
    await page.getByRole("button", { name: "退出预览", exact: true }).click();
    expect(await page.evaluate(() => document.cookie)).not.toContain("nx_as_user=1");

    await page.goto("/apps?forbidden=1");
    await expect(page.getByText("没有访问权限", { exact: true })).toBeVisible({ timeout: 15_000 });
    await page.getByRole("button", { name: "知道了", exact: true }).click();
    await checkNarrowFit(page);

    // 7. 下架隐藏 + 两步确认恢复默认，再写入正式简介。
    await page.goto("/prod");
    await prodRowOf(page, alphaTitle).getByRole("button", { name: "编辑入口" }).click();
    const unpubDialog = page.getByRole("dialog", { name: `编辑入口 · ${alphaTitle}` });
    await unpubDialog.getByRole("switch", { name: /在大厅上架/ }).click();
    await unpubDialog.getByRole("button", { name: "保存配置", exact: true }).click();
    await expect(unpubDialog).toBeHidden({ timeout: 15_000 });

    await page.goto("/apps");
    await expect(appCardOf(page, alphaTitle)).toHaveCount(0);

    await page.goto("/prod");
    await prodRowOf(page, alphaTitle).getByRole("button", { name: "编辑入口" }).click();
    const resetDialog = page.getByRole("dialog", { name: `编辑入口 · ${alphaTitle}` });
    await resetDialog.getByRole("button", { name: "恢复默认", exact: true }).click();
    await resetDialog.getByRole("button", { name: /确认恢复默认/ }).click();
    await expect(resetDialog).toBeHidden({ timeout: 15_000 });
    expect(
      (
        await page.request.put(`/api/v1/portal/admin/apps/${alpha.id}`, {
          data: {
            entryMode: "subpath",
            subpath: "",
            externalUrl: "",
            icon: "app-window",
            description: finalDesc,
            published: true,
            sortOrder: 0,
          },
        })
      ).status(),
    ).toBe(200);

    // 8. 普通用户视角：无管理控件、500 保列表、原位抽屉预选与独立页联动、/prod 挡板零管理请求。
    const {
      ctx: userCtx,
      page: userPage,
      clean: cleanUser,
    } = await openSignedInContext(browser, baseURL, user);
    try {
      const sent = recordRequests(userPage);
      await expect(userPage).toHaveURL(/\/apps$/, { timeout: 15_000 });
      await expect(mainNav(userPage).getByRole("link")).toHaveText(["应用大厅", "我的意见"]);
      await expect(
        workspaceLaunchersRegion(userPage).getByRole("link", { name: "服务器控制台" }),
      ).toHaveCount(0);

      const userCard = appCardOf(userPage, alphaTitle);
      await expect(userCard).toContainText(finalDesc, { timeout: 15_000 });
      await expect(userCard.getByRole("link", { name: "入口设置" })).toHaveCount(0);
      await assertAppsRefresh500PreservesCard(userPage, userCard);
      await checkNarrowFit(userPage);

      await userCard.getByRole("button", { name: "提意见" }).click();
      const drawer = userPage.getByRole("dialog", { name: "意见与追问互动" });
      await expect(drawer).toHaveAttribute("aria-modal", "true");
      await expect(drawer.getByLabel("工程", { exact: true })).toHaveValue(alpha.id);
      await drawer.getByRole("link", { name: "在独立页面查看全部 →" }).click();
      await expect(userPage).toHaveURL(new RegExp(`/my-feedback\\?projectId=${alpha.id}$`), {
        timeout: 15_000,
      });
      await expect(userPage.getByLabel("工程", { exact: true })).toHaveValue(alpha.id);

      const beforeProd = sent.length;
      await userPage.goto("/prod");
      await expect(userPage.getByText("需要管理员", { exact: true })).toBeVisible({
        timeout: 15_000,
      });
      expect(
        sent.slice(beforeProd).filter((req) => req.url.includes("/api/v1/portal/admin")),
      ).toEqual([]);
      cleanUser();
    } finally {
      await userCtx.close();
    }
    cleanAdmin();
  });

  test("faceMode=prod：根路径 / 自动重定向到 /apps，门户侧栏严格 2 项零管理污染，进入 /prod 切换服务器控制台侧栏（AP-12）", async ({
    browser,
    page,
    baseURL,
  }) => {
    const cleanAdmin = watchForMistakes(page);
    await mockFaceAndSignIn(page, "prod", ACCOUNTS.main);
    await page.goto("/");
    await expect(page).toHaveURL(/\/apps$/, { timeout: 15_000 });
    await expect(page.getByRole("group", { name: "导航视角" })).toHaveCount(0);

    // 门户壳层（/apps）：即使系统管理员登录，主导航亦严格仅 2 项，管理控制台通过下方「工作区入口」_blank 打开。
    await expect(mainNav(page).getByRole("link")).toHaveText(["应用大厅", "我的意见"]);
    await expect(
      workspaceLaunchersRegion(page).getByRole("link", { name: "服务器控制台", exact: true }),
    ).toHaveAttribute("target", "_blank");

    // 切换至 /prod（nexus · 服务器控制台）：呈现 7 项 prod 管理菜单并隐藏全部研发与门户项。
    await page.goto("/prod");
    await expect(page.locator("aside")).toContainText("nexus · 服务器控制台");
    const adminNav = mainNav(page);
    for (const label of ["生产管理台", "人员", "用户组", "数据地图", "设置"]) {
      await expect(adminNav.getByRole("link", { name: label, exact: true })).toBeVisible();
    }
    await expect(adminNav.getByRole("link", { name: /^意见/ })).toBeVisible();
    await expect(adminNav.getByRole("link", { name: /^AI 网关/ })).toBeVisible();
    for (const hidden of [
      "应用大厅",
      "我的意见",
      "系统状态",
      "工作台",
      "控制芯核",
      "组织拓扑",
      "工程",
      "会话",
      "服务器",
      "回执",
    ]) {
      await expect(adminNav.getByRole("link", { name: hidden, exact: true })).toHaveCount(0);
    }

    const userCtx = await browser.newContext(baseURL === undefined ? {} : { baseURL });
    try {
      const userPage = await userCtx.newPage();
      const cleanUser = watchForMistakes(userPage);
      await mockFaceAndSignIn(userPage, "prod", ACCOUNTS.other);
      const userNav = mainNav(userPage);
      await expect(userNav.getByRole("link")).toHaveText(["应用大厅", "我的意见"]);
      await expect(workspaceLaunchersRegion(userPage)).toHaveCount(0);
      await expect(userPage.getByRole("button", { name: "新建我的工程" })).toHaveCount(0);
      cleanUser();
    } finally {
      await userCtx.close();
    }
    cleanAdmin();
  });
});
