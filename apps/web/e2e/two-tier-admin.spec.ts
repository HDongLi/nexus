// Two-tier admin end-to-end walkthrough (2026-12-10 T-0116, Slice 2A-FE: E1-S2, E1-S3, E1-S4):
// Concurrency-safe: creates isolated timestamped users/groups/projects and never touches ACCOUNTS.other.
// Verifies: self-created project auto-promotion to project admin (0 exploratory 403s) -> Dev collaborator
// blocked before grant & editable with read-only badge after grant -> Prod project-admin access sheet
// (group + direct viewer) & entry config with 0 requests to system-admin panels & viewer blocked on Dev ->
// system-admin two-step ConfirmButton project-admin transfer (last-1 guard) + 430×932 narrow fit.
import { expect, test } from "@playwright/test";
import { ACCOUNTS } from "./accounts.ts";
import { SKIP_LINKS, canReleaseOnce, ensureProject } from "./deploy-kit.ts";
import { recordRequests } from "./servers-kit.ts";
import { signIn } from "./sign-in.ts";
import {
  appCardOf,
  assertNarrowFit430x932,
  createTestUser,
  deployProjectForPortal,
  focusHeader,
  mainNav,
  openActorPage,
  prodRowOf,
  transferProjectAdminViaDrawer,
  type OpenedActor,
} from "./two-tier-admin-kit.ts";
import { watchForMistakes } from "./watch.ts";

const stamp = Date.now().toString(36);

test.describe("两级管理员与双面工程赋权（E1-S2 / E1-S3 / E1-S4）", () => {
  test("自建工程晋升、Dev 协作者赋权前后门禁、Prod 工程管理员访问授权与零超管请求、系统管理员移交及 430×932 适配", async ({
    browser,
    page,
    baseURL,
  }) => {
    test.skip(!canReleaseOnce, SKIP_LINKS);
    test.setTimeout(180_000);

    const cleanChief = watchForMistakes(page);
    await signIn(page, ACCOUNTS.main);

    const tag = `${stamp}-${String(test.info().retry)}`;
    const alice = await createTestUser(page, `tta_alice_${tag}`, `甲建工 ${tag}`);
    const bob = await createTestUser(page, `tta_bob_${tag}`, `乙接管 ${tag}`);
    const carol = await createTestUser(page, `tta_carol_${tag}`, `丙协作 ${tag}`);
    const dave = await createTestUser(page, `tta_dave_${tag}`, `丁直访 ${tag}`);
    const eve = await createTestUser(page, `tta_eve_${tag}`, `戊组员 ${tag}`);

    const groupName = `运营访问组-${tag}`;
    const madeGroup = await page.request.post("/api/v1/groups", {
      data: { name: groupName, memberIds: [eve.id] },
    });
    expect(madeGroup.status()).toBe(201);

    const chiefOnlyTitle = `底座专管工程 ${tag}`;
    await ensureProject(page, `tta-chief-${tag}`, chiefOnlyTitle);

    const opened: OpenedActor[] = [];
    const open = async (actor: Parameters<typeof openActorPage>[2]): Promise<OpenedActor> => {
      const handle = await openActorPage(browser, baseURL, actor);
      opened.push(handle);
      return handle;
    };

    try {
      // ---- 1. E1-S4：普通用户 alice 建工程前无 /prod 权限，建工程后即时晋升工程管理员 ----
      const { page: alicePage } = await open(alice);
      const alice403s: string[] = [];
      alicePage.on("response", (res) => {
        if (res.status() === 403 && res.url().includes("/api/v1/")) alice403s.push(res.url());
      });
      await expect(
        mainNav(alicePage).getByRole("link", { name: "生产管理台", exact: true }),
      ).toHaveCount(0);
      const aliceLaunchers = alicePage.getByRole("region", { name: "工作区入口" });
      await expect(aliceLaunchers.getByRole("link", { name: "开发者控制台" })).toHaveCount(0);
      await expect(aliceLaunchers.getByRole("link", { name: "服务器控制台" })).toHaveCount(0);
      const aliceReqsBefore = recordRequests(alicePage);
      await alicePage.goto("/prod");
      await expect(alicePage.getByText("需要管理员", { exact: true })).toBeVisible({
        timeout: 15_000,
      });
      expect(
        aliceReqsBefore.filter((r) =>
          /\/api\/v1\/(portal\/admin|backups|extensions|dr)/.test(r.url),
        ),
      ).toEqual([]);

      const alphaSlug = `tta-alpha-${tag}`;
      const alphaTitle = `自治工程 ${tag}`;
      await alicePage.goto("/dev");
      await alicePage.getByRole("button", { name: "新建工程" }).first().click();
      const createDialog = alicePage.getByRole("dialog", { name: "新建工程" });
      await createDialog.getByLabel("短名", { exact: true }).fill(alphaSlug);
      await createDialog.getByLabel("显示名", { exact: true }).fill(alphaTitle);
      await createDialog.getByRole("button", { name: "创建", exact: true }).click();
      await expect(createDialog).toBeHidden({ timeout: 30_000 });

      await expect(focusHeader(alicePage)).toContainText(alphaTitle, { timeout: 15_000 });
      await expect(
        focusHeader(alicePage).getByRole("button", { name: "协作与权限" }),
      ).toBeVisible();
      await expect(
        mainNav(alicePage).getByRole("link", { name: "能力网关", exact: true }),
      ).toBeVisible();
      await expect(
        aliceLaunchers.getByRole("link", { name: "开发者控制台", exact: true }),
      ).toHaveAttribute("href", "/projects");

      const listed = (await (await alicePage.request.get("/api/v1/projects")).json()) as {
        projects: Array<{ id: string; slug: string }>;
      };
      const alphaId = listed.projects.find((item) => item.slug === alphaSlug)?.id ?? "";
      expect(alphaId).not.toBe("");

      // ---- 2. E1-S3：赋权前 carol 访问被拦；alice 在 Dev 抽屉赋权后 carol 可研发协同且仅见只读徽标 ----
      const { page: carolPage } = await open(carol);
      await carolPage.goto(`/projects/${alphaId}`);
      await expect(carolPage.getByText("这个工程不存在，或者你看不到它。")).toBeVisible({
        timeout: 15_000,
      });
      expect((await carolPage.request.get(`/api/v1/projects/${alphaId}/sessions`)).status()).toBe(
        404,
      );

      await focusHeader(alicePage).getByRole("button", { name: "协作与权限" }).click();
      const teamDrawer = alicePage.getByRole("dialog", { name: `协作与权限 · ${alphaTitle}` });
      await expect(teamDrawer).toBeVisible();
      await expect(
        teamDrawer.getByRole("region", { name: "工程管理员" }).getByText(alice.displayName),
      ).toBeVisible();
      await expect(teamDrawer.getByRole("button", { name: "保存工程管理员" })).toHaveCount(0);

      await teamDrawer.getByLabel("搜索研发协作者").fill(carol.username);
      await teamDrawer
        .getByRole("list", { name: "研发协作者选人清单" })
        .locator("li")
        .filter({ hasText: carol.username })
        .getByRole("button", { name: "添加", exact: true })
        .click();
      await teamDrawer.getByRole("button", { name: "保存协作者", exact: true }).click();
      await expect(teamDrawer.getByText("研发协作者已保存")).toBeVisible({ timeout: 15_000 });
      await assertNarrowFit430x932(alicePage);
      await teamDrawer.getByRole("button", { name: "关闭", exact: true }).last().click();
      await expect(teamDrawer).toBeHidden();

      await carolPage.goto(`/dev?project=${alphaId}`);
      await expect(focusHeader(carolPage)).toContainText(alphaTitle, { timeout: 15_000 });
      await expect(focusHeader(carolPage).getByText("协作者", { exact: true })).toBeVisible();
      await expect(focusHeader(carolPage).getByRole("button", { name: "协作与权限" })).toHaveCount(
        0,
      );
      expect(
        (
          await carolPage.request.post(`/api/v1/projects/${alphaId}/sessions`, {
            data: { kind: "chat", name: "carol-topic" },
          })
        ).status(),
      ).toBe(201);

      await carolPage.goto(`/projects/${alphaId}`);
      await expect(carolPage.getByRole("heading", { level: 1, name: alphaTitle })).toBeVisible({
        timeout: 15_000,
      });
      await expect(carolPage.getByText("协作者", { exact: true })).toBeVisible();
      for (const btn of ["协作与权限", "改显示名", "删除工程"]) {
        await expect(carolPage.getByRole("button", { name: btn, exact: true })).toHaveCount(0);
      }

      // ---- 3. E1-S2：Prod 工程管理员分权（零请求超管面板）、访问授权抽屉与「生产权限不上开发面」 ----
      await deployProjectForPortal(page, alphaId, tag);

      const { page: davePage } = await open(dave);
      await davePage.goto("/apps");
      await expect(davePage.getByText("还没有可用的应用")).toBeVisible({ timeout: 15_000 });
      expect((await davePage.request.get(`/api/auth/check?app=${alphaSlug}`)).status()).toBe(403);

      await alicePage.goto("/apps");
      await expect(mainNav(alicePage).getByRole("link")).toHaveText(["应用大厅", "我的意见"]);
      await expect(
        aliceLaunchers.getByRole("link", { name: "开发者控制台", exact: true }),
      ).toHaveAttribute("href", "/projects");
      await expect(
        aliceLaunchers.getByRole("link", { name: "服务器控制台", exact: true }),
      ).toHaveAttribute("href", "/prod");

      const aliceProdReqs = recordRequests(alicePage);
      await alicePage.goto("/prod");
      const expectedAdminNav = ["组织拓扑", "企业本体", "生产管理台", "工程", "服务器"];
      await expect(mainNav(alicePage).getByRole("link")).toHaveText(expectedAdminNav);
      const alphaProdRow = prodRowOf(alicePage, alphaTitle);
      await expect(alphaProdRow).toBeVisible({ timeout: 15_000 });
      await expect(prodRowOf(alicePage, chiefOnlyTitle)).toHaveCount(0);
      await expect(alphaProdRow.getByText("零组授权（普通用户不可见）")).toBeVisible();
      await expect(alphaProdRow).toContainText("已授权 0 个用户组 · 0 名直接用户");

      await expect(alicePage.getByRole("navigation", { name: "生产管理快捷导航" })).toHaveCount(0);
      for (const region of ["备份运维", "异地容灾", "存活监控"]) {
        await expect(alicePage.getByRole("region", { name: region })).toHaveCount(0);
      }
      expect(
        aliceProdReqs.filter((r) =>
          /\/api\/v1\/(backups|extensions|dr|inspection|users|groups)/.test(r.url),
        ),
      ).toEqual([]);
      expect(alice403s, "工程管理员全流程零探测性 403 请求").toEqual([]);

      await alphaProdRow.getByRole("button", { name: "编辑入口" }).click();
      const entryDialog = alicePage.getByRole("dialog", { name: `编辑入口 · ${alphaTitle}` });
      await entryDialog.getByLabel("应用简介", { exact: true }).fill("工程管理员自主上架简介");
      await entryDialog.getByRole("button", { name: "保存配置", exact: true }).click();
      await expect(entryDialog).toBeHidden({ timeout: 15_000 });
      await expect(alphaProdRow).toContainText("工程管理员自主上架简介");

      await alphaProdRow.getByRole("button", { name: "访问授权" }).click();
      const accessSheet = alicePage.getByRole("dialog", { name: `访问授权 · ${alphaTitle}` });
      await accessSheet
        .getByRole("list", { name: "可选访问用户组清单" })
        .locator("li")
        .filter({ hasText: groupName })
        .getByRole("button", { name: "授权", exact: true })
        .click();
      await accessSheet.getByLabel("搜索直接访问用户").fill(dave.username);
      await accessSheet
        .getByRole("list", { name: "直接访问用户清单" })
        .locator("li")
        .filter({ hasText: dave.username })
        .getByRole("button", { name: "授权", exact: true })
        .click();
      await assertNarrowFit430x932(alicePage);

      const accessPutRoute = `**/api/v1/projects/${alphaId}/access`;
      await alicePage.route(accessPutRoute, (route) =>
        route.request().method() === "PUT"
          ? route.fulfill({
              status: 500,
              contentType: "application/json",
              body: JSON.stringify({
                error: { code: "internal_error", message: "boom", requestId: "req-tta-access-500" },
              }),
            })
          : route.continue(),
      );
      await accessSheet.getByRole("button", { name: "保存访问授权", exact: true }).click();
      await expect(accessSheet.getByRole("alert")).toContainText("req-tta-access-500", {
        timeout: 15_000,
      });
      await alicePage.unroute(accessPutRoute);

      await accessSheet.getByRole("button", { name: "保存访问授权", exact: true }).click();
      await expect(accessSheet).toBeHidden({ timeout: 15_000 });

      await expect(alphaProdRow.getByText("零组授权（普通用户不可见）")).toHaveCount(0);
      await expect(alphaProdRow).toContainText("已授权 1 个用户组 · 1 名直接用户");

      await alicePage.goto("/apps");
      await appCardOf(alicePage, alphaTitle).getByRole("link", { name: "入口设置" }).click();
      await expect(alicePage).toHaveURL(new RegExp(`/prod\\?project=${alphaId}$`), {
        timeout: 15_000,
      });
      const deepSheet = alicePage.getByRole("dialog", { name: `访问授权 · ${alphaTitle}` });
      await expect(deepSheet).toBeVisible({ timeout: 15_000 });
      await deepSheet.getByRole("button", { name: "取消", exact: true }).click();

      await davePage.reload();
      await expect(appCardOf(davePage, alphaTitle)).toContainText("工程管理员自主上架简介", {
        timeout: 15_000,
      });
      await expect(
        appCardOf(davePage, alphaTitle).getByRole("link", { name: "入口设置" }),
      ).toHaveCount(0);
      const daveAuth = await davePage.request.get(`/api/auth/check?app=${alphaSlug}`);
      expect(daveAuth.status()).toBe(200);
      expect(daveAuth.headers()["x-nexus-role"]).toBe("user");
      const daveSessions = await davePage.request.get(`/api/v1/projects/${alphaId}/sessions`);
      expect(daveSessions.status()).toBe(404);

      // ---- 4. E1-S4：系统管理员经 8 秒两步确认 ConfirmButton 将工程管理员移交给 bob（禁清空最后 1 人） ----
      await transferProjectAdminViaDrawer(page, alphaId, alphaTitle, alice, bob);

      await alicePage.goto(`/projects/${alphaId}`);
      await expect(alicePage.getByText("这个工程不存在，或者你看不到它。")).toBeVisible({
        timeout: 15_000,
      });
      const { page: bobPage } = await open(bob);
      await bobPage.goto(`/projects/${alphaId}`);
      await expect(bobPage.getByRole("button", { name: "协作与权限" })).toBeVisible({
        timeout: 15_000,
      });
      await expect(bobPage.getByRole("button", { name: "删除工程", exact: true })).toBeVisible();
    } finally {
      for (const item of opened) {
        item.clean();
        await item.ctx.close();
      }
    }
    cleanChief();
  });
});
