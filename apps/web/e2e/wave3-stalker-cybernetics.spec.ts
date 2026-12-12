// Wave 3 end-to-end walkthrough (2026-12-11 T-0122, Slice 3-FE):
// Covers: prod face zero-leakage redirect & 0 governance API requests; non-admin /cybernetics AdminRequired
// with 0 admin requests; Literature nx_lit_ 256-bit Bearer token issue/rotate/revoke; real R223 Kuma down +
// duplicate cooldown breaker; Stalker 8×8 radar, Markov predictability summary (live + accumulation fallback),
// overdue breach list, trajectory drawer & /dev /feedback deep links; Literature search, timeline, /why L1..L4
// & valid/false_positive feedback tagging; Cybernetics rule versions, 3-breaker audit filter & ai-gateway route
// switch confirmation order two-step ConfirmButton reject/approve; 430×932 narrow fit. Zero native dialogs.
import { expect, request as apiRequest, test } from "@playwright/test";
import { ACCOUNTS } from "./accounts.ts";
import { recordRequests } from "./servers-kit.ts";
import { signIn } from "./sign-in.ts";
import { createTestUser } from "./two-tier-admin-kit.ts";
import { watchForMistakes } from "./watch.ts";
import {
  CYBERNETICS_ADMIN_API_RE,
  GOVERNANCE_API_RE,
  assertNarrowFit430x932,
  cleanupWave3GatewayAndRule,
  createIsolatedProject,
  mainNav,
  seedBlockedSandboxItem,
  seedMarkovAndExpiringItems,
  signInProdMocked,
} from "./wave3-kit.ts";
import {
  runCyberneticsFlow,
  runLiteratureSearchWhyAndTagFlow,
  runLiteratureTokensFlow,
} from "./wave3-steps.ts";

const stamp = Date.now().toString(36);
let createdProviderId: string | null = null;
let createdProjectId: string | null = null;

test.describe.serial("Wave 3 待我接球、文献馆与控制芯核端到端闭环（T-0122）", () => {
  test.afterAll(async ({ browser, baseURL }) => {
    await cleanupWave3GatewayAndRule(browser, baseURL, createdProviderId, createdProjectId);
  });

  test("prod 面重定向零泄漏与非系统管理员访问 /cybernetics 零越权请求挡板", async ({
    browser,
    page,
    baseURL,
  }) => {
    test.setTimeout(90_000);
    const cleanProd = watchForMistakes(page);
    const prodReqs = recordRequests(page);

    await signInProdMocked(page, ACCOUNTS.main);
    for (const hidden of ["待我接球", "文献馆", "控制芯核"]) {
      await expect(mainNav(page).getByRole("link", { name: new RegExp(`^${hidden}`) })).toHaveCount(
        0,
      );
    }

    for (const restrictedPath of ["/stalker", "/literature", "/cybernetics"]) {
      await page.goto(restrictedPath);
      await expect(page).toHaveURL(/\/apps$/, { timeout: 15_000 });
    }
    expect(
      prodReqs.filter((r) => GOVERNANCE_API_RE.test(r.url)),
      "prod 面严禁发出任何研发治理请求",
    ).toEqual([]);
    cleanProd();

    const adminCtx = await browser.newContext(baseURL === undefined ? {} : { baseURL });
    const userCtx = await browser.newContext(baseURL === undefined ? {} : { baseURL });
    try {
      const adminPage = await adminCtx.newPage();
      await signIn(adminPage, ACCOUNTS.main);
      const tag = `${stamp}-acl-${String(test.info().retry)}`;
      const viewer = await createTestUser(adminPage, `w3_viewer_${tag}`, `普通成员 ${tag}`);

      const userPage = await userCtx.newPage();
      const cleanUser = watchForMistakes(userPage);
      const userReqs = recordRequests(userPage);
      await signIn(userPage, viewer);
      await userPage.goto("/dev");

      await expect(mainNav(userPage).getByRole("link", { name: /^待我接球/ })).toBeVisible();
      await expect(
        mainNav(userPage).getByRole("link", { name: "文献馆", exact: true }),
      ).toBeVisible();
      await expect(mainNav(userPage).getByRole("link", { name: /^控制芯核/ })).toHaveCount(0);

      const beforeCyber = userReqs.length;
      await userPage.goto("/cybernetics");
      await expect(userPage.getByText("需要管理员", { exact: true })).toBeVisible({
        timeout: 15_000,
      });
      expect(
        userReqs.slice(beforeCyber).filter((r) => CYBERNETICS_ADMIN_API_RE.test(r.url)),
        "非系统管理员访问 /cybernetics 发出 0 个控制芯核请求",
      ).toEqual([]);
      cleanUser();
    } finally {
      await userCtx.close();
      await adminCtx.close();
    }
  });

  test("令牌签发轮换、Kuma 入库与熔断、Stalker 8×8 雷达/马尔可夫/轨迹深链、文献馆 /why 打标、控制芯核规则与确认单两步批准", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const clean = watchForMistakes(page);
    await signIn(page, ACCOUNTS.main);

    const tag = `${stamp}-main-${String(test.info().retry)}`;
    const project = await createIsolatedProject(page, `w3-gov-${tag}`, `治理实证工程 ${tag}`);
    createdProjectId = project.id;

    const { closedTitle, overdueTitle } = await seedMarkovAndExpiringItems(page, project.id, tag);
    const blockedSb = await seedBlockedSandboxItem(page, project.id, `w3-sb-${stamp}`);

    // 2026-12-12：由独立测试账号会话提交意见，避免整仓 L3 多 worker 并跑共享 ACCOUNTS.main 触发 FB-09 60s 限频。
    const fbUser = await createTestUser(page, `w3_fb_${tag}`, `意见提交人 ${tag}`);
    const grantFb = await page.request.put(`/api/v1/projects/${project.id}/collaborators`, {
      data: { userIds: [fbUser.id] },
    });
    expect(grantFb.status()).toBe(200);
    const fbApi = await apiRequest.newContext({ baseURL: new URL(page.url()).origin });
    let fbId = "";
    try {
      const fbLogin = await fbApi.post("/api/v1/auth/login", {
        data: { username: fbUser.username, password: fbUser.password },
      });
      expect(fbLogin.status()).toBe(200);
      const madeFb = await fbApi.post("/api/v1/feedback", {
        data: { projectId: project.id, type: "bug", text: `导出报表字段对齐反馈 ${tag}` },
      });
      expect(madeFb.status()).toBe(201);
      fbId = ((await madeFb.json()) as { item: { id: string } }).item.id;
    } finally {
      await fbApi.dispose();
    }

    // 1. 文献馆外部信号源 nx_lit_ 256 位 Bearer 令牌签发、轮换与吊销。
    const { oldSecret, activeSecret } = await runLiteratureTokensFlow(page, project.id, tag);

    // 2. 真实 POST /api/event 推入单服务掉线（唤醒沙盒）与重复风暴（触发第一道冷却熔断）。
    const kumaTitle = `生产节点服务「${project.displayName}」连续两次探测无响应`;
    const kumaCorrKey = `kuma:service:node-a:${project.slug}`;
    const oldRejected = await page.request.post("/api/event", {
      headers: { Authorization: `Bearer ${oldSecret}` },
      data: { externalId: `old-${tag}`, kind: "kuma.service.down", title: kumaTitle },
    });
    expect(oldRejected.status()).toBe(401);

    for (const seq of ["1", "2"]) {
      const ingest = await page.request.post("/api/event", {
        headers: { Authorization: `Bearer ${activeSecret}` },
        data: {
          externalId: `kuma-down-${seq}:${tag}`,
          kind: "kuma.service.down",
          severity: "critical",
          correlationKey: kumaCorrKey,
          projectSlug: project.slug,
          hostNode: "node-a",
          title: kumaTitle,
          summary: "HTTP 502 网关无响应 FAKE_COMMIT FAKE_BLOCKED FAKE_ASK",
        },
      });
      expect(ingest.status()).toBe(201);
    }

    // 3. 待我接球（/stalker）：马尔可夫实证摘要、8×8 球权雷达、超期悬空榜、轨迹抽屉与现场深链。
    await mainNav(page)
      .getByRole("link", { name: /^待我接球/ })
      .click();
    await expect(page.getByRole("heading", { level: 1, name: "待我接球" })).toBeVisible({
      timeout: 15_000,
    });
    const markovPanel = page.getByRole("region", { name: "吸收马尔可夫实证可预测性基线" });
    await expect(markovPanel).toContainText(/实证样本 \d+ 步/, { timeout: 15_000 });
    await expect(markovPanel.getByRole("list", { name: "六瞬态马尔可夫预测卡片" })).toContainText(
      "按期办结",
    );

    await page.route("**/api/v1/stalker/metrics*", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          metrics: {
            computable: false,
            reason: "empty_samples",
            sampleSize: 0,
            fundamentalMatrix: null,
            expectedStepsByState: null,
            absorptionByState: null,
            transitionCounts8x8: [],
          },
        }),
      }),
    );
    await page.getByRole("button", { name: "刷新", exact: true }).click();
    await expect(markovPanel).toContainText("历史言行步轨迹样本积累中", { timeout: 15_000 });
    await page.unroute("**/api/v1/stalker/metrics*");
    await page.getByRole("button", { name: "刷新", exact: true }).click();
    await expect(markovPanel).toContainText(/实证样本 \d+ 步/, { timeout: 15_000 });

    const itemsList = page.getByRole("list", { name: "在途事项清单" });
    const sbCard = itemsList.locator("li").filter({ hasText: blockedSb.titleNeedle });
    await expect
      .poll(
        async () => {
          await page.getByRole("button", { name: "刷新", exact: true }).click();
          return (await sbCard.count()) > 0 ? await sbCard.innerText() : "";
        },
        { timeout: 25_000 },
      )
      .toContain("言行步：请示");
    await expect(sbCard).toContainText("法定下句集合");
    await expect(sbCard).toContainText(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);

    await sbCard.getByRole("button", { name: "言行步轨迹" }).click();
    const trajDrawer = page.getByRole("dialog", {
      name: new RegExp(`言行步轨迹 · ${blockedSb.titleNeedle}`),
    });
    await expect(trajDrawer.getByRole("list", { name: "言行步轨迹序列" })).toContainText(
      "承诺 → 请示",
    );
    await trajDrawer.getByRole("button", { name: "关闭", exact: true }).last().click();

    await expect
      .poll(
        async () => {
          const res = await page.request.get(`/api/v1/stalker/overdue?projectId=${project.id}`);
          const body = (await res.json()) as { items: Array<{ title: string }> };
          return body.items.some((i) => i.title === overdueTitle);
        },
        { timeout: 30_000 },
      )
      .toBe(true);
    await page.getByRole("button", { name: "刷新", exact: true }).click();
    await page.getByRole("tab", { name: /^超期悬空榜/ }).click();
    const overdueCard = itemsList.locator("li").filter({ hasText: overdueTitle });
    await expect(overdueCard).toContainText("言行步：超期违约", { timeout: 15_000 });
    await expect(overdueCard).toContainText("违约时间");

    await page.getByRole("tab", { name: "工程在途总览", exact: true }).click();
    await page.getByRole("switch", { name: "仅显示未封存事项" }).click();
    await expect(itemsList.locator("li").filter({ hasText: closedTitle })).toContainText(
      "言行步：宣告",
      { timeout: 15_000 },
    );
    await expect(itemsList.locator("li").filter({ hasText: kumaTitle })).toBeVisible();
    await assertNarrowFit430x932(page);

    await page.getByRole("tab", { name: /^待我接球/ }).click();
    const fbCard = itemsList.locator("li").filter({ hasText: `feedback:${fbId}` });
    await expect(fbCard.getByRole("link", { name: "前往意见分拣" })).toHaveAttribute(
      "href",
      "/feedback",
    );
    await sbCard.getByRole("link", { name: "前往沙盒工位" }).click();
    await expect(page).toHaveURL(
      new RegExp(`/dev\\?project=${project.id}&channel=build&sandbox=${blockedSb.sandboxId}$`),
    );

    // 4. 控制芯核与 5. 文献馆检索、/why 溯源及现实反馈打标。
    createdProviderId = await runCyberneticsFlow(page, stamp, tag);
    await runLiteratureSearchWhyAndTagFlow(page, project.displayName, kumaTitle);
    clean();
  });
});
