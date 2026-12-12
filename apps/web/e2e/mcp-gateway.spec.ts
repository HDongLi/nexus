// Unified Skill & MCP Reverse-Proxy Security Gateway (/mcp-gateway) E2E walkthrough (2026-12-11 T-0128):
// Covers: prod face sidebar hide & /mcp-gateway -> /apps redirect with 0 gateway API requests;
// ordinary non-project-admin user onboarding card with 0 gateway / 0 403 requests;
// system admin [工程能力与外部接入 | 全局可信目录] zero-shadow switcher, global Skill + HTTP/stdio MCP & masked secret;
// project admin two-tier isolation (no global catalog tab, 0 403 requests), global capability Switch bindings & override badge,
// 422 credential scan inline Notice preserving draft, SSRF 400 inline Notice & zero stdio option,
// nxgw_ token issue + standard mcpServers JSON snippet copy + live JSON-RPC 2.0 (initialize, 202 notifications/initialized,
// prompts/get, tools/list, tools/call secret injection & PEM private-key redaction), two-step ConfirmButton revoke -> 401,
// and 430×932 narrow viewport zero horizontal overflow. Zero native browser dialogs.
import { expect, test } from "@playwright/test";
import { ACCOUNTS } from "./accounts.ts";
import {
  FIXTURE_PEM_BLOCK,
  PROJECT_UPSTREAM_SECRET,
  assertNarrowFit430x932,
  mainNav,
  signInProdMocked,
  startE2eHttpMcpUpstream,
  type E2eHttpMcpUpstream,
} from "./mcp-gateway-kit.ts";
import { runByoaTokenRpcAndRevokeFlow, runSystemAdminCatalogFlow } from "./mcp-gateway-steps.ts";
import { recordRequests } from "./servers-kit.ts";
import { signIn } from "./sign-in.ts";
import { createTestUser, openActorPage } from "./two-tier-admin-kit.ts";
import { watchForMistakes } from "./watch.ts";

const stamp = Date.now().toString(36);
const GATEWAY_API_RE = /\/api\/v1\/mcp-gateway(\/|$)/;

let upstream: E2eHttpMcpUpstream;

test.describe.serial("统一 Skill & MCP 安全网关（/mcp-gateway，T-0128）", () => {
  test.beforeAll(async () => {
    upstream = await startE2eHttpMcpUpstream();
  });

  test.afterAll(async () => {
    await upstream.close();
  });

  test("prod 面侧栏隐藏且直访重定向 /apps 零网关请求；无管辖工程普通用户展示引导卡且零 403 请求", async ({
    browser,
    page,
    baseURL,
  }) => {
    test.setTimeout(90_000);
    const cleanProd = watchForMistakes(page);
    const prodReqs = recordRequests(page);

    await signInProdMocked(page, ACCOUNTS.main);
    await expect(mainNav(page).getByRole("link", { name: "能力网关", exact: true })).toHaveCount(0);

    await page.goto("/mcp-gateway");
    await expect(page).toHaveURL(/\/apps$/, { timeout: 15_000 });
    expect(prodReqs.filter((r) => GATEWAY_API_RE.test(r.url))).toEqual([]);
    cleanProd();

    const adminCtx = await browser.newContext(baseURL === undefined ? {} : { baseURL });
    try {
      const adminPage = await adminCtx.newPage();
      await signIn(adminPage, ACCOUNTS.main);
      const tag = `${stamp}-v-${String(test.info().retry)}`;
      const viewer = await createTestUser(adminPage, `gw_viewer_${tag}`, `普通成员 ${tag}`);

      const opened = await openActorPage(browser, baseURL, viewer);
      try {
        const viewerReqs = recordRequests(opened.page);
        let count403 = 0;
        opened.page.on("response", (res) => {
          if (res.status() === 403) count403 += 1;
        });

        await opened.page.goto("/dev");
        await expect(opened.page.locator("aside")).toContainText("nexus · 开发者");
        await expect(mainNav(opened.page).getByRole("link").first()).toHaveText("工作台");
        await expect(
          mainNav(opened.page).getByRole("link", { name: "能力网关", exact: true }),
        ).toHaveCount(0);

        await opened.page.goto("/mcp-gateway");
        await expect(
          opened.page.getByRole("heading", { level: 1, name: "能力网关" }),
        ).toBeVisible();
        await expect(opened.page.getByText("尚未管辖任何工程")).toBeVisible();
        await expect(opened.page.getByText(/新建工程后你将自动成为该工程管理员/)).toBeVisible();
        await expect(opened.page.getByRole("link", { name: "前往工程页新建工程" })).toHaveAttribute(
          "href",
          "/projects",
        );
        expect(viewerReqs.filter((r) => GATEWAY_API_RE.test(r.url))).toEqual([]);
        expect(count403).toBe(0);
        opened.clean();
      } finally {
        await opened.ctx.close();
      }
    } finally {
      await adminCtx.close();
    }
  });

  test("全局可信目录、工程两级装配与 422/SSRF 行内拦截、签发 nxgw_ 令牌复制 mcpServers JSON 调真上游 RPC 脱敏与吊销 401", async ({
    browser,
    page,
    baseURL,
  }) => {
    test.setTimeout(180_000);
    const cleanSys = watchForMistakes(page);
    const tag = `${stamp}-m-${String(test.info().retry)}`;
    const slugs = {
      skillSlug: `gw-review-${tag}`,
      globalHttpSlug: `gw-shared-${tag}`,
      globalStdioSlug: `gw-stdio-${tag}`,
      projHttpSlug: `proj-ops-${tag}`,
    };

    await signIn(page, ACCOUNTS.main);
    const { projAdmin, otherProjId } = await runSystemAdminCatalogFlow(page, upstream, tag, slugs);
    cleanSys();

    const opened = await openActorPage(browser, baseURL, projAdmin);
    try {
      const pPage = opened.page;
      let pAdmin403 = 0;
      pPage.on("response", (res) => {
        if (res.status() === 403) pAdmin403 += 1;
      });

      const myProjRes = await pPage.request.post("/api/v1/projects", {
        data: { slug: `gw-alpha-${tag}`, displayName: `网关实证工程 ${tag}` },
      });
      expect(myProjRes.status()).toBe(201);
      const myProj = (
        (await myProjRes.json()) as { project: { id: string; slug: string; displayName: string } }
      ).project;

      await pPage.goto(`/mcp-gateway?project=${otherProjId}`);
      await expect(pPage).toHaveURL(new RegExp(`project=${myProj.id}$`), { timeout: 15_000 });
      await expect(
        mainNav(pPage).getByRole("link", { name: "能力网关", exact: true }),
      ).toBeVisible();
      await expect(pPage.getByRole("tab", { name: "全局可信目录" })).toHaveCount(0);
      await expect(pPage.getByLabel("当前管辖工程").locator("option")).toHaveCount(1);

      const bindPanel = pPage.getByRole("region", { name: "全局可信能力挂载与生效预览" });
      for (const switchName of [
        `全局审查规约 ${tag} (${slugs.skillSlug})`,
        `全局共享工具源 ${tag} (${slugs.globalHttpSlug})`,
        `本机受控工具 ${tag} (${slugs.globalStdioSlug})`,
      ]) {
        await bindPanel.getByRole("switch", { name: switchName }).click();
      }
      const effRegion = pPage.getByRole("region", { name: "最终生效能力预览" });
      for (const boundSlug of [slugs.skillSlug, slugs.globalHttpSlug, slugs.globalStdioSlug]) {
        await expect(effRegion.locator("li").filter({ hasText: boundSlug })).toContainText(
          "全局可信",
        );
      }

      await pPage.getByRole("button", { name: "新建工程 Skill" }).click();
      const pSkillDlg = pPage.getByRole("dialog", { name: "新建工程专属 Skill" });
      await pSkillDlg.getByLabel("短名（slug）").fill(slugs.skillSlug);
      await pSkillDlg.getByLabel("标题").fill(`工程定制审查规约 ${tag}`);
      await pSkillDlg.getByLabel("SKILL.md 正文").fill(`# Dirty\n${FIXTURE_PEM_BLOCK}`);
      await pSkillDlg.getByRole("button", { name: "保存 Skill" }).click();
      await expect(pSkillDlg.getByRole("alert")).toContainText("private-key-block");
      await expect(pSkillDlg.getByLabel("标题")).toHaveValue(`工程定制审查规约 ${tag}`);

      await pSkillDlg
        .getByLabel("SKILL.md 正文")
        .fill("# Project Custom Review\n工程专属覆盖版本。");
      await pSkillDlg.getByRole("button", { name: "保存 Skill" }).click();
      await expect(pSkillDlg).toBeHidden({ timeout: 15_000 });
      await expect(effRegion.locator("li").filter({ hasText: slugs.skillSlug })).toContainText(
        "工程专属覆盖",
      );

      await pPage.getByRole("button", { name: "新建远端 MCP" }).click();
      const pSrvDlg = pPage.getByRole("dialog", { name: "新建工程远端 MCP 服务" });
      await expect(pSrvDlg.getByRole("group", { name: "传输协议选择" })).toHaveCount(0);
      await pSrvDlg.getByLabel("短名（slug）").fill(slugs.projHttpSlug);
      await pSrvDlg.getByLabel("标题").fill(`工程专属工具源 ${tag}`);
      await pSrvDlg
        .getByLabel("远端 HTTP 端点 URL")
        .fill("http://169.254.169.254/latest/meta-data/");
      await pSrvDlg.getByRole("button", { name: "保存 MCP 服务" }).click();
      await expect(pSrvDlg.getByRole("alert")).toContainText("远端地址被 SSRF 安全策略拦截");
      await expect(pSrvDlg.getByRole("alert")).toContainText("云元数据网段");
      await expect(pSrvDlg.getByLabel("标题")).toHaveValue(`工程专属工具源 ${tag}`);

      await pSrvDlg.getByLabel("远端 HTTP 端点 URL").fill(upstream.projectMcpUrl);
      await pSrvDlg.getByLabel("上游认证请求头名称（可选）").fill("X-Custom-Auth");
      await pSrvDlg.getByLabel("上游代持认证密钥（可选）").fill(PROJECT_UPSTREAM_SECRET);
      await pSrvDlg.getByRole("button", { name: "保存 MCP 服务" }).click();
      await expect(pSrvDlg).toBeHidden({ timeout: 15_000 });
      await expect(pPage.getByRole("list", { name: "工程专属 MCP 清单" })).toContainText(
        "代持密钥 ••••7732",
      );
      expect(await pPage.locator("body").innerText()).not.toContain(PROJECT_UPSTREAM_SECRET);

      // 编辑工程远端 MCP 留空密钥：验证原加密密钥与掩码保持不变
      await pPage
        .getByRole("list", { name: "工程专属 MCP 清单" })
        .getByRole("button", { name: "编辑", exact: true })
        .click();
      const editSrvDlg = pPage.getByRole("dialog", { name: "编辑工程远端 MCP 服务" });
      await editSrvDlg.getByLabel("简介（可选）").fill("留空保密更新验证");
      await editSrvDlg.getByRole("button", { name: "保存 MCP 服务" }).click();
      await expect(editSrvDlg).toBeHidden({ timeout: 15_000 });
      await expect(pPage.getByRole("list", { name: "工程专属 MCP 清单" })).toContainText(
        "代持密钥 ••••7732",
      );

      await assertNarrowFit430x932(pPage);
      await runByoaTokenRpcAndRevokeFlow(pPage, myProj.slug, slugs);
      expect(pAdmin403).toBe(0);
      opened.clean();
    } finally {
      await opened.ctx.close();
    }
  });
});
