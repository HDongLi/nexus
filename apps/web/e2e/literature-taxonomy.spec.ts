// Wave 5A end-to-end walkthrough (2026-12-12 T-0126, design.md §5.3):
// Covers: portal business-domain inheritance ("销售与合同"); R223 multi-anchor OCEL 2.0 objects ingest;
// Tier 1 enterprise 5 business-domain facets navigation & Tier 2 5 change-intent genre filtering +
// monotonic auto-promotion (evolution -> incident); OCEL object chip cross-case reverse lookup & clear;
// list card compact <span> chips with 0 nested <button>; inner 8×8 speech-act trace + absorbing
// Markov N=(I-Q)^(-1) expected remaining steps (transient + closed 0.0 steps); two-tier admin inline
// taxonomy calibration, collaborator 403 block, lock protection against subsequent critical overwrite,
// L3 /why audit trail & 430×932 narrow viewport zero horizontal overflow. Zero native dialogs.
import { expect, test } from "@playwright/test";
import { ACCOUNTS } from "./accounts.ts";
import { seedTaxonomyScenario } from "./literature-taxonomy-kit.ts";
import { signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";
import { assertNarrowFit430x932, mainNav } from "./wave3-kit.ts";

const stamp = Date.now().toString(36);

test.describe("Wave 5A 文献馆三层同心圆事项分类与 OCEL 多锚点档案柜（T-0126）", () => {
  test("门户业务域继承、双层分面检索、OCEL 多锚点跨卷反查、8×8 轨迹马尔可夫预测与两级管理员原位校准锁死", async ({
    browser,
    page,
    baseURL,
  }) => {
    test.setTimeout(180_000);
    const clean = watchForMistakes(page);
    await signIn(page, ACCOUNTS.main);

    const tag = `${stamp}-${String(test.info().retry)}`;
    const seeded = await seedTaxonomyScenario(page, tag);

    await page.goto("/dev");
    await mainNav(page).getByRole("link", { name: "文献馆", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name: "文献馆" })).toBeVisible({
      timeout: 15_000,
    });

    // 1. 第一层：企业五大业务职能域分面导航与 ADR-0004 按钮零阴影校验。
    const domainRegion = page.getByRole("region", { name: "企业业务职能域导航" });
    for (const preset of [
      "全部业务域",
      "产品与研发",
      "销售与合同",
      "生产与质量",
      "财务与人力",
      "运营与通用",
      "未归域",
    ]) {
      await expect(
        domainRegion.getByRole("button", { name: new RegExp(`^${preset}`) }),
      ).toBeVisible();
    }
    const salesDomainBtn = domainRegion.getByRole("button", { name: /^销售与合同/ });
    const btnShadow = await salesDomainBtn.evaluate((el) => getComputedStyle(el).boxShadow);
    expect(btnShadow).toBe("none");

    await salesDomainBtn.click();
    await expect(salesDomainBtn).toHaveAttribute("aria-pressed", "true");

    const caseList = page.getByRole("list", { name: "文献案卷清单" });
    const salesCardItem = caseList.locator("li").filter({ hasText: seeded.salesCaseTitle });
    await expect(salesCardItem).toBeVisible({ timeout: 15_000 });
    await expect(salesCardItem).toContainText("销售与合同");
    await expect(salesCardItem).toContainText("外部标识 · 年度销售主合同");
    await expect(caseList.locator("li").filter({ hasText: seeded.feedbackCaseKey })).toHaveCount(0);

    // 核验无障碍规范：左侧整卡 <button> 内仅渲染纯展示 <span>，绝不嵌套 <button>。
    const nestedButtonsInCard = await salesCardItem.locator("button button").count();
    expect(nestedButtonsInCard).toBe(0);

    // 2. 第二层：五大变更意图题材分面筛选与自动单调升格（演进 -> 应急，意见 -> 纠偏）。
    await domainRegion.getByRole("button", { name: /^全部业务域/ }).click();
    const genreGroup = page.getByRole("group", { name: "变更意图题材筛选" });
    await genreGroup.getByRole("button", { name: /^纠偏/ }).click();
    const fbCard = caseList.locator("li").filter({ hasText: seeded.feedbackCaseKey });
    await expect(fbCard).toBeVisible({ timeout: 15_000 });
    await expect(fbCard).toContainText("产品与研发");
    await expect(fbCard).toContainText("纠偏");

    await genreGroup.getByRole("button", { name: /^应急/ }).click();
    const promotedCard = caseList.locator("li").filter({ hasText: seeded.promotedTitle });
    await expect(promotedCard).toBeVisible({ timeout: 15_000 });
    await expect(promotedCard).toContainText("应急");
    await genreGroup.getByRole("button", { name: /^全部题材/ }).click();

    // 3. OCEL 2.0 多锚点对象标签跨案卷反查与第 6 列「锚点对象类型」过滤。
    await salesCardItem.locator("button").first().click();
    const detailPanel = page.getByRole("region", { name: "案卷详情" });
    const anchorGroup = detailPanel.getByRole("group", { name: "关联锚点对象" });
    await anchorGroup
      .getByRole("button", { name: new RegExp(`外部标识 · 年度销售主合同.*${seeded.contractId}`) })
      .click();

    const anchorStatus = page.getByRole("status", { name: "当前锚点筛选" });
    await expect(anchorStatus).toContainText(seeded.contractId);
    await expect(caseList.locator("li").filter({ hasText: seeded.salesCaseTitle })).toBeVisible();
    await expect(caseList.locator("li").filter({ hasText: seeded.crossCaseTitle })).toBeVisible();
    await expect(caseList.locator("li").filter({ hasText: seeded.feedbackCaseKey })).toHaveCount(0);

    await anchorStatus.getByRole("button", { name: "清除锚点", exact: true }).click();
    await expect(anchorStatus).toHaveCount(0);

    const filterPanel = page.getByRole("region", { name: "案卷多维检索" });
    await filterPanel.getByLabel("锚点对象类型", { exact: true }).selectOption("external");
    await expect(caseList.locator("li").filter({ hasText: seeded.salesCaseTitle })).toBeVisible();
    await filterPanel.getByRole("button", { name: "清空筛选", exact: true }).click();

    // 4. 内层 8×8 言行步轨迹与吸收马尔可夫 N=(I-Q)^(-1) 期望剩余步数（在途瞬态 + 已封存 0.0 步）。
    await filterPanel.getByLabel("工程", { exact: true }).selectOption(seeded.rdProject.id);
    const activeMarkovCard = caseList.locator("li").filter({ hasText: seeded.activeMarkovKey });
    await expect(activeMarkovCard).toBeVisible({ timeout: 15_000 });
    await activeMarkovCard.locator("button").first().click();

    const traceCard = detailPanel.getByRole("region", { name: "言行步轨迹与马尔可夫预测" });
    await expect(traceCard.getByRole("list", { name: "案卷言行步跃迁链" })).toContainText(
      /开卷[\s\S]*意见 \(↔\)[\s\S]*承诺 \(↔\)/,
    );
    await expect(traceCard).toContainText("当前态：承诺");
    await expect(traceCard).toContainText(/期望剩余 \d+\.\d 步/);
    await expect(traceCard).toContainText(/按期办结率 \d+\.\d%/);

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
    await expect(traceCard).toContainText("马尔可夫样本积累中", { timeout: 15_000 });
    await page.unroute("**/api/v1/stalker/metrics*");
    await page.getByRole("button", { name: "刷新", exact: true }).click();
    await expect(traceCard).toContainText(/期望剩余 \d+\.\d 步/, { timeout: 15_000 });

    const closedMarkovCard = caseList.locator("li").filter({ hasText: seeded.closedMarkovKey });
    await closedMarkovCard.locator("button").first().click();
    await expect(traceCard).toContainText("已宣告封存（剩余 0.0 步）");
    await expect(traceCard).toContainText(/同初态（意见）基线期望 \d+\.\d 步/);

    clean();

    // 5. 两级管理员原位分类校准门禁：普通协作者隐藏写控件且直调 PATCH 回 403；工程管理员校准锁死防覆盖。
    const ctxOpts = baseURL === undefined ? {} : { baseURL };
    const collabCtx = await browser.newContext(ctxOpts);
    const pAdminCtx = await browser.newContext(ctxOpts);
    try {
      const collabPage = await collabCtx.newPage();
      const cleanCollab = watchForMistakes(collabPage);
      await signIn(collabPage, seeded.collabUser);
      await collabPage.goto("/dev");
      await mainNav(collabPage).getByRole("link", { name: "文献馆", exact: true }).click();
      await expect(
        collabPage
          .getByRole("list", { name: "文献案卷清单" })
          .locator("li")
          .filter({ hasText: seeded.salesCaseTitle }),
      ).toBeVisible({ timeout: 15_000 });
      await expect(
        collabPage.getByRole("region", { name: "案卷详情" }).getByRole("region", {
          name: "案卷分类校准",
        }),
      ).toHaveCount(0);

      const forbiddenPatch = await collabPage.request.patch(
        `/api/v1/literature/cases/${seeded.salesCaseId}/taxonomy`,
        { data: { businessDomain: "法务与合规", intentGenre: "governance" } },
      );
      expect(forbiddenPatch.status()).toBe(403);
      cleanCollab();

      const pAdminPage = await pAdminCtx.newPage();
      const cleanPAdmin = watchForMistakes(pAdminPage);
      await signIn(pAdminPage, seeded.projAdminUser);
      await pAdminPage.goto("/dev");
      await mainNav(pAdminPage).getByRole("link", { name: "文献馆", exact: true }).click();
      await pAdminPage
        .getByRole("list", { name: "文献案卷清单" })
        .locator("li")
        .filter({ hasText: seeded.salesCaseTitle })
        .locator("button")
        .first()
        .click();

      const pAdminDetail = pAdminPage.getByRole("region", { name: "案卷详情" });
      const calibrator = pAdminDetail.getByRole("region", { name: "案卷分类校准" });
      await expect(calibrator).toContainText("自动推导", { timeout: 15_000 });
      await calibrator.getByRole("button", { name: "校准分类", exact: true }).click();

      await calibrator.getByLabel("业务职能域", { exact: true }).fill("域".repeat(33));
      await expect(calibrator).toContainText("业务职能域最多 32 个码点");
      await expect(
        calibrator.getByRole("button", { name: "保存分类校准", exact: true }),
      ).toBeDisabled();

      await calibrator.getByLabel("业务职能域", { exact: true }).fill("法务与合规");
      await calibrator.getByLabel("变更意图题材", { exact: true }).selectOption("governance");

      await pAdminPage.route("**/api/v1/literature/cases/*/taxonomy", (route) =>
        route.fulfill({
          status: 422,
          contentType: "application/json",
          body: JSON.stringify({
            error: {
              code: "literature_text_blocked",
              message: "文本命中凭据安检规则",
              requestId: "req-tax-422",
            },
          }),
        }),
      );
      await calibrator.getByRole("button", { name: "保存分类校准", exact: true }).click();
      await expect(calibrator.getByRole("alert")).toContainText("内容被凭据安检拦截");
      await expect(calibrator.getByRole("alert")).toContainText("req-tax-422");
      await pAdminPage.unroute("**/api/v1/literature/cases/*/taxonomy");

      await calibrator.getByRole("button", { name: "保存分类校准", exact: true }).click();

      await expect(calibrator.getByText("案卷分类已人工校准并锁定")).toBeVisible({
        timeout: 15_000,
      });
      await expect(pAdminDetail).toContainText("人工已校准");
      await expect(
        pAdminPage
          .getByRole("region", { name: "企业业务职能域导航" })
          .getByRole("button", { name: /^法务与合规/ }),
      ).toBeVisible({ timeout: 15_000 });

      await pAdminDetail.getByRole("tab", { name: "/why 因果溯源", exact: true }).click();
      await expect(pAdminDetail.getByRole("region", { name: "L3 球权与人工决策" })).toContainText(
        "人工分类校准：法务与合规 · 治理",
        { timeout: 15_000 },
      );

      // 再次向同一 correlationKey 推入 critical 掉线告警，验证人工校准锁不被自动升格冲掉。
      const afterCalibrateIngest = await page.request.post("/api/v1/literature/ingest", {
        headers: { Authorization: `Bearer ${seeded.tokenSecret}` },
        data: {
          source: "kuma-bridge",
          externalId: `sales-after-lock:${tag}`,
          kind: "kuma.service.down",
          severity: "critical",
          correlationKey: seeded.salesCorrKey,
          projectSlug: seeded.salesProject.slug,
          title: `${seeded.salesCaseTitle} 后续告警`,
        },
      });
      expect(afterCalibrateIngest.status()).toBe(201);

      await pAdminPage.getByRole("button", { name: "刷新", exact: true }).click();
      const lockedCard = pAdminPage
        .getByRole("list", { name: "文献案卷清单" })
        .locator("li")
        .filter({ hasText: seeded.salesCaseTitle });
      await expect(lockedCard).toContainText("法务与合规", { timeout: 15_000 });
      await expect(lockedCard).toContainText("治理");
      await expect(lockedCard).toContainText("人工已校准");

      await assertNarrowFit430x932(pAdminPage);
      cleanPAdmin();
    } finally {
      await pAdminCtx.close();
      await collabCtx.close();
    }
  });
});
