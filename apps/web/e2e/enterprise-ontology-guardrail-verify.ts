import { expect, type Page } from "@playwright/test";
import {
  seedPhaseTransitionCase,
  seedStalkerDemoItems,
  type GuardrailMcpUpstream,
} from "./enterprise-ontology-guardrail-kit.ts";
import type { GuardrailProjectRef } from "./enterprise-ontology-guardrail-steps.ts";
import { callGatewayRpcJson } from "./mcp-gateway-kit.ts";
import { assertNarrowFit430x932 } from "./wave3-kit.ts";

/**
 * Wave 7 端到端后半程验证（2026-12-12 T-0138，单文件 ≤ 220 行）：
 * /stalker 父子单自动唤醒与违约二分 -> /cybernetics 高危护栏两步放行与硬阻断 -> /literature 5×5 相变矩阵与 nx:// 跳转。
 */

export async function verifyStalkerNestedAndBreaches(
  page: Page,
  projectId: string,
  tag: string,
): Promise<void> {
  const { parentTitle, unacceptedTitle, pledgeBreachTitle } = await seedStalkerDemoItems(
    page,
    projectId,
    tag,
  );
  await page.goto("/stalker");
  await page.getByRole("tab", { name: "工程在途总览", exact: true }).click();
  const stalkerList = page.getByRole("list", { name: "在途事项清单" });
  const parentCard = stalkerList.locator("li").filter({ hasText: parentTitle });
  await expect(parentCard).toContainText("责任角色：代理角色", { timeout: 15_000 });
  await expect(parentCard).toContainText("执行阶段：空闲");
  await expect(parentCard).toContainText("跳数 h=0/3");

  await parentCard.getByRole("button", { name: "言行步轨迹" }).click();
  const trajDrawer = page.getByRole("dialog", { name: `言行步轨迹 · ${parentTitle}` });
  const subForm = trajDrawer.getByRole("form", { name: "派生并发子单表单" });
  const subTitle = `审批灰度窗口 ${tag}`;
  await subForm.getByLabel("子单标题", { exact: true }).fill(subTitle);
  await subForm.getByLabel("子单说明", { exact: true }).fill("请工程管理员确认发布窗口");
  await subForm.getByRole("button", { name: "派生子单", exact: true }).click();
  await expect(trajDrawer).toContainText("执行阶段：挂起等子单", { timeout: 15_000 });
  await expect(trajDrawer).toContainText("h=0/3");

  const subTree = trajDrawer.getByRole("list", { name: "并发派生子单树" });
  await expect(subTree).toContainText(subTitle);
  await subTree
    .locator("li")
    .filter({ hasText: subTitle })
    .getByRole("button", { name: "宣告办结" })
    .click();
  await expect(trajDrawer).toContainText("执行阶段：空闲", { timeout: 15_000 });
  await trajDrawer.getByRole("button", { name: "关闭", exact: true }).last().click();

  await expect
    .poll(
      async () => {
        const r = await page.request.get(`/api/v1/stalker/overdue?projectId=${projectId}`);
        const d = (await r.json()) as { items: Array<{ title: string }> };
        return (
          d.items.some((i) => i.title === unacceptedTitle) &&
          d.items.some((i) => i.title === pledgeBreachTitle)
        );
      },
      { timeout: 30_000 },
    )
    .toBe(true);
  await page.getByRole("button", { name: "刷新", exact: true }).click();
  await page.getByRole("tab", { name: /^超期悬空榜/ }).click();
  await expect(stalkerList.locator("li").filter({ hasText: unacceptedTitle })).toContainText(
    "未接单超时",
    { timeout: 15_000 },
  );
  await expect(stalkerList.locator("li").filter({ hasText: pledgeBreachTitle })).toContainText(
    "承诺后违约",
    { timeout: 15_000 },
  );
  await expect(page.getByRole("region", { name: "吸收马尔可夫实证可预测性基线" })).toContainText(
    /未接单超时 [1-9]\d*/,
  );
  await assertNarrowFit430x932(page);
}

export async function verifyCyberneticsMcpGuardrail(
  page: Page,
  upstream: GuardrailMcpUpstream,
  srvSlug: string,
  rpcUrl: string,
  rpcHeaders: Record<string, string>,
): Promise<void> {
  const mutateTool = `${srvSlug}__prod_ledger_mutate`;
  const blockedCall = await callGatewayRpcJson(page.request, rpcUrl, rpcHeaders, {
    id: 10,
    method: "tools/call",
    params: { name: mutateTool, arguments: { amount: 42 } },
  });
  expect(blockedCall.status).toBe(200);
  expect(blockedCall.json).toMatchObject({
    error: { code: -32044, data: { verdict: "require_approval", mutability: "critical_write" } },
  });
  expect(upstream.hitCount("prod_ledger_mutate")).toBe(0);

  await page.goto("/cybernetics");
  const mcpCard = page
    .getByRole("list", { name: "待处理路由切换确认单" })
    .locator("li")
    .filter({ hasText: mutateTool });
  await expect(mcpCard).toContainText("高危关键写", { timeout: 15_000 });
  await mcpCard.getByLabel("裁决备注", { exact: true }).fill("实证复核通过准予放行");
  await mcpCard.getByRole("button", { name: "批准放行", exact: true }).click();
  await expect(mcpCard.getByText("批准高危 MCP 工具放行之前")).toBeVisible();
  await mcpCard.getByRole("button", { name: /^再点一次确认放行/ }).click();
  await expect(mcpCard).toHaveCount(0, { timeout: 15_000 });

  const allowedCall = await callGatewayRpcJson(page.request, rpcUrl, rpcHeaders, {
    id: 11,
    method: "tools/call",
    params: { name: mutateTool, arguments: { amount: 42 } },
  });
  expect(allowedCall.status).toBe(200);
  expect(allowedCall.rawText).toContain("ledger_mutated:prod_ledger_mutate:42");
  expect(upstream.hitCount("prod_ledger_mutate")).toBe(1);

  const evalRegion = page.getByRole("region", { name: "三道熔断与自动派单透明审计流" });
  await evalRegion.getByLabel("判定结论筛选", { exact: true }).selectOption("guardrail_allowed");
  await expect(evalRegion.getByRole("list", { name: "熔断与派单审计清单" })).toContainText(
    mutateTool,
    { timeout: 15_000 },
  );

  const guardRuleRow = page
    .getByRole("list", { name: "控制芯核规则列表" })
    .locator("li")
    .filter({ hasText: "rule-critical-mcp-write-guard" });
  await guardRuleRow.getByLabel("护栏处置模式", { exact: true }).selectOption("deny");
  await expect(guardRuleRow).toContainText("护栏模式：代码硬阻断", { timeout: 15_000 });

  const deniedCall = await callGatewayRpcJson(page.request, rpcUrl, rpcHeaders, {
    id: 12,
    method: "tools/call",
    params: { name: `${srvSlug}__prod_ledger_purge`, arguments: {} },
  });
  expect(deniedCall.json).toMatchObject({
    error: { code: -32043, data: { verdict: "deny", mutability: "critical_write" } },
  });
  expect(upstream.hitCount("prod_ledger_purge")).toBe(0);

  await evalRegion.getByLabel("判定结论筛选", { exact: true }).selectOption("guardrail_denied");
  await expect(evalRegion.getByRole("list", { name: "熔断与派单审计清单" })).toContainText(
    "prod_ledger_purge",
    { timeout: 15_000 },
  );
  await guardRuleRow.getByLabel("护栏处置模式", { exact: true }).selectOption("require_approval");
  await expect(guardRuleRow).toContainText("护栏模式：需人工确认", { timeout: 15_000 });
  await assertNarrowFit430x932(page);
}

export async function verifyLiteraturePhaseAndOntologyJump(
  page: Page,
  project: GuardrailProjectRef,
  projectUri: string,
  tag: string,
): Promise<void> {
  const phaseCase = await seedPhaseTransitionCase(page, project, tag);
  await page.goto("/literature");
  const matrixPanel = page.getByRole("region", { name: "5×5 实证意图相变矩阵" });
  await expect(matrixPanel).toContainText(/跨态升格 [1-9]\d* 卷/, { timeout: 15_000 });
  await matrixPanel.getByRole("button", { name: "展开相变矩阵", exact: true }).click();
  await expect(matrixPanel.getByRole("table", { name: "5×5 意图相变概率表" })).toBeVisible();

  const litList = page.getByRole("list", { name: "文献案卷清单" });
  const phaseCard = litList.locator("li").filter({ hasText: phaseCase.caseTitle });
  await expect(phaseCard).toContainText("相变：演进 → 应急", { timeout: 15_000 });
  await phaseCard.locator("button").first().click();
  await assertNarrowFit430x932(page);

  await page
    .getByRole("region", { name: "案卷详情" })
    .getByRole("link", { name: projectUri })
    .click();
  await expect(page).toHaveURL(new RegExp(`/ontology\\?uri=${encodeURIComponent(projectUri)}`));
  await expect(page.getByRole("region", { name: "本体对象详情" })).toContainText(projectUri, {
    timeout: 15_000,
  });
}
