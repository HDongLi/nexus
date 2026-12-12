import { expect, type Page } from "@playwright/test";
import { UPSTREAM_URL, assertNarrowFit430x932, mainNav } from "./wave3-kit.ts";

/**
 * Wave 3 端到端走查分步执行函数（2026-12-11 T-0122，单文件 ≤ 300 行）。
 */

export async function runLiteratureTokensFlow(
  page: Page,
  projectId: string,
  tag: string,
): Promise<{ oldSecret: string; activeSecret: string }> {
  await page.goto("/dev");
  await mainNav(page).getByRole("link", { name: "文献馆", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "文献馆" })).toBeVisible({
    timeout: 15_000,
  });
  await page.getByRole("button", { name: "外部信号源令牌" }).click();
  const tokenDrawer = page.getByRole("dialog", { name: "外部信号源令牌" });
  await expect(tokenDrawer).toBeVisible();

  const tokenName = `探针桥令牌-${tag}`;
  await tokenDrawer.getByLabel("信号源标识", { exact: true }).fill("kuma-bridge");
  await tokenDrawer.getByLabel("令牌名称", { exact: true }).fill(tokenName);
  await tokenDrawer.getByLabel("默认关联工程", { exact: true }).selectOption(projectId);
  await tokenDrawer.getByRole("button", { name: "签发令牌", exact: true }).click();

  await expect(tokenDrawer.getByText("信号源令牌已签发：明文仅显示这一次")).toBeVisible({
    timeout: 15_000,
  });
  const oldSecret = (
    await tokenDrawer.getByTestId("literature-revealed-secret").innerText()
  ).trim();
  expect(oldSecret).toMatch(/^nx_lit_[A-Za-z0-9_-]{40,}$/);
  await expect(tokenDrawer.getByRole("button", { name: "复制令牌" })).toBeVisible();

  const tokenRow = tokenDrawer
    .getByRole("list", { name: "外部信号源令牌清单" })
    .locator("li")
    .filter({ hasText: tokenName });
  await tokenRow.getByRole("button", { name: "轮换", exact: true }).click();
  await tokenRow.getByRole("button", { name: /^再点一次确认轮换/ }).click();
  await expect(tokenDrawer.getByText("信号源令牌已轮换：明文仅显示这一次")).toBeVisible({
    timeout: 15_000,
  });
  const activeSecret = (
    await tokenDrawer.getByTestId("literature-revealed-secret").innerText()
  ).trim();
  expect(activeSecret).toMatch(/^nx_lit_[A-Za-z0-9_-]{40,}$/);
  expect(activeSecret).not.toBe(oldSecret);

  const tempTokenName = `临时吊销令牌-${tag}`;
  await tokenDrawer.getByLabel("令牌名称", { exact: true }).fill(tempTokenName);
  await tokenDrawer.getByRole("button", { name: "签发令牌", exact: true }).click();
  const tempRow = tokenDrawer
    .getByRole("list", { name: "外部信号源令牌清单" })
    .locator("li")
    .filter({ hasText: tempTokenName });
  await expect(tempRow).toBeVisible({ timeout: 15_000 });
  await tempRow.getByRole("button", { name: "吊销", exact: true }).click();
  await tempRow.getByRole("button", { name: /^再点一次确认吊销/ }).click();
  await expect(tempRow).toHaveCount(0, { timeout: 15_000 });

  await assertNarrowFit430x932(page);
  await tokenDrawer.getByRole("button", { name: "关闭", exact: true }).last().click();
  await expect(tokenDrawer).toBeHidden();
  return { oldSecret, activeSecret };
}

export async function runCyberneticsFlow(page: Page, stamp: string, tag: string): Promise<string> {
  const madeProv = await page.request.post("/api/v1/ai-gateway/providers", {
    data: {
      slug: `w3-up-${stamp}`,
      name: `芯核假上游 ${stamp}`,
      baseUrl: UPSTREAM_URL,
      apiKeyEnvVar: "AI_GATEWAY_KEY_E2E",
      models: ["gpt-4.1-mini", "gpt-4.1"],
    },
  });
  expect(madeProv.status()).toBe(201);
  const providerId = ((await madeProv.json()) as { provider: { id: string } }).provider.id;

  await page.goto("/cybernetics");
  await expect(page.getByRole("heading", { level: 1, name: "控制芯核" })).toBeVisible({
    timeout: 15_000,
  });
  await expect(mainNav(page).getByRole("link", { name: /^控制芯核/ })).toHaveClass(
    /bg-fill-strong/,
  );

  // 1. 版本化规则调整冷却秒数、递增版本号并查阅不可变版本历史。
  const rulesRegion = page.getByRole("region", { name: "版本化规则清单" });
  await expect(rulesRegion).toContainText("强制人工两步确认", { timeout: 15_000 });
  const hostRuleRow = rulesRegion
    .getByRole("list", { name: "控制芯核规则列表" })
    .locator("li")
    .filter({ hasText: "kuma-host-offline-alert" });
  await hostRuleRow.getByLabel("冷却秒数", { exact: true }).fill("1200");
  await hostRuleRow.getByRole("button", { name: "保存冷却", exact: true }).click();
  await expect(hostRuleRow).toContainText(/v[2-9]\d* · 已启用/, { timeout: 15_000 });
  await hostRuleRow.getByRole("button", { name: "版本历史", exact: true }).click();
  const verDialog = page.getByRole("dialog", {
    name: "规则版本历史 · kuma-host-offline-alert",
  });
  await expect(verDialog).toContainText("冷却 1200 秒", { timeout: 15_000 });
  await verDialog.getByRole("button", { name: "关闭", exact: true }).last().click();

  // 2. 三道熔断与自动派单透明审计流按判定结论筛选。
  const evalRegion = page.getByRole("region", { name: "三道熔断与自动派单透明审计流" });
  await evalRegion.getByLabel("判定结论筛选", { exact: true }).selectOption("breaker_cooldown");
  await expect(evalRegion.getByRole("list", { name: "熔断与派单审计清单" })).toContainText(
    "第一道熔断：冷却窗折叠",
    { timeout: 15_000 },
  );
  await evalRegion.getByLabel("判定结论筛选", { exact: true }).selectOption("auto_executed");
  await expect(evalRegion.getByRole("list", { name: "熔断与派单审计清单" })).toContainText(
    "自动派单执行",
    { timeout: 15_000 },
  );

  // 3. 拟定路由切换确认单：显式选「默认供应商（不指定）」切自由文本模型 + 120 字备注校验 -> 两步驳回 -> 两步批准下发生效。
  await page.getByRole("button", { name: "拟定路由切换单" }).click();
  const propPanel = page.getByRole("region", { name: "拟定路由切换确认单" });
  await propPanel.getByLabel("目标节点", { exact: true }).selectOption("local");
  await propPanel.getByLabel("目标能力", { exact: true }).selectOption("embed");
  await propPanel.getByLabel("目标供应商", { exact: true }).selectOption("");
  await expect(propPanel.getByLabel("目标供应商", { exact: true })).toHaveValue("");
  await propPanel.getByLabel("目标模型", { exact: true }).fill("custom-embed-v2");
  const rejectSummary = `待驳回默认供应商嵌入路由 ${tag}`;
  await propPanel.getByLabel("路由切换说明", { exact: true }).fill(rejectSummary);
  await propPanel.getByLabel("路由备注", { exact: true }).fill("备".repeat(121));
  await propPanel.getByRole("button", { name: "提交路由切换确认单", exact: true }).click();
  await expect(propPanel.getByRole("alert")).toContainText("路由备注最多 120 个字符");
  await propPanel.getByLabel("路由备注", { exact: true }).fill("默认供应商自由模型");
  await propPanel.getByRole("button", { name: "提交路由切换确认单", exact: true }).click();
  await expect(propPanel).toBeHidden({ timeout: 15_000 });

  const rejectCard = page
    .getByRole("list", { name: "待处理路由切换确认单" })
    .locator("li")
    .filter({ hasText: rejectSummary });
  await expect(rejectCard).toContainText("默认供应商");
  await expect(rejectCard).toContainText("custom-embed-v2");
  await rejectCard.getByRole("button", { name: "驳回", exact: true }).click();
  await rejectCard.getByRole("button", { name: /^再点一次确认驳回/ }).click();
  await expect(rejectCard).toHaveCount(0, { timeout: 15_000 });

  await page.getByRole("button", { name: "拟定路由切换单" }).click();
  const approveProp = page.getByRole("region", { name: "拟定路由切换确认单" });
  await approveProp.getByLabel("目标节点", { exact: true }).selectOption("local");
  await approveProp.getByLabel("目标能力", { exact: true }).selectOption("text");
  await approveProp.getByLabel("目标供应商", { exact: true }).selectOption(providerId);
  await approveProp.getByLabel("目标模型", { exact: true }).selectOption("gpt-4.1-mini");
  const approveSummary = `切换文本路由至容灾模型 ${tag}`;
  await approveProp.getByLabel("路由切换说明", { exact: true }).fill(approveSummary);
  await approveProp.getByRole("button", { name: "提交路由切换确认单", exact: true }).click();
  await expect(approveProp).toBeHidden({ timeout: 15_000 });

  await page.getByRole("button", { name: "拟定路由切换单" }).click();
  const dupPanel = page.getByRole("region", { name: "拟定路由切换确认单" });
  await dupPanel.getByLabel("路由切换说明", { exact: true }).fill("重复在途冲突校验");
  await dupPanel.getByRole("button", { name: "提交路由切换确认单", exact: true }).click();
  await expect(dupPanel.getByRole("alert")).toContainText("该节点与能力已有在途路由切换确认单", {
    timeout: 15_000,
  });
  await dupPanel.getByRole("button", { name: "收起", exact: true }).click();

  const approvalCard = page
    .getByRole("list", { name: "待处理路由切换确认单" })
    .locator("li")
    .filter({ hasText: approveSummary });
  await approvalCard.getByLabel("裁决备注", { exact: true }).fill("核验通过准予下发");
  await approvalCard.getByRole("button", { name: "批准并跨面下发", exact: true }).click();
  await expect(approvalCard.getByText("批准跨面下发之前")).toBeVisible();
  await approvalCard.getByRole("button", { name: /^再点一次确认下发/ }).click();
  await expect(approvalCard).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByText(/近期已裁决确认单/)).toBeVisible();

  const liveRoutes = await page.request.get("/api/v1/ai-gateway/routes");
  const routesBody = (await liveRoutes.json()) as {
    routes: Array<{ capability: string; model: string }>;
  };
  expect(routesBody.routes.find((r) => r.capability === "text")?.model).toBe("gpt-4.1-mini");
  await assertNarrowFit430x932(page);
  return providerId;
}

export async function runLiteratureSearchWhyAndTagFlow(
  page: Page,
  projectDisplayName: string,
  kumaTitle: string,
): Promise<void> {
  await page.goto("/dev");
  await mainNav(page).getByRole("link", { name: "文献馆", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "文献馆" })).toBeVisible({
    timeout: 15_000,
  });
  const filterPanel = page.getByRole("region", { name: "案卷多维检索" });
  await filterPanel.getByLabel("关键词", { exact: true }).fill(projectDisplayName);
  await filterPanel.getByLabel("信号来源", { exact: true }).selectOption("kuma-bridge");
  await filterPanel.getByLabel("严重度", { exact: true }).selectOption("critical");
  await filterPanel.getByLabel("现实反馈标签", { exact: true }).selectOption("untagged");

  const caseList = page.getByRole("list", { name: "文献案卷清单" });
  await expect(caseList.locator("li").filter({ hasText: kumaTitle })).toBeVisible({
    timeout: 15_000,
  });
  const detailPanel = page.getByRole("region", { name: "案卷详情" });
  await expect(detailPanel.getByRole("list", { name: "案卷轨迹时间线" })).toContainText(kumaTitle);

  await detailPanel.getByRole("tab", { name: "/why 因果溯源", exact: true }).click();
  for (const layerTitle of [
    "L1 触发信号",
    "L2 规则与熔断版本",
    "L3 球权与人工决策",
    "L4 回执与核销",
  ]) {
    await expect(detailPanel.getByRole("region", { name: layerTitle })).toBeVisible();
  }

  await filterPanel.getByLabel("现实反馈标签", { exact: true }).selectOption("");
  const tagBox = detailPanel.getByRole("region", { name: "现实反馈打标" });
  await tagBox.getByLabel("现实反馈备注", { exact: true }).fill("初筛误报演练记录");
  await tagBox.getByRole("button", { name: "标为误报噪音", exact: true }).click();
  await expect(tagBox.getByText("现实反馈标签已记录")).toBeVisible({ timeout: 15_000 });

  await filterPanel.getByLabel("现实反馈标签", { exact: true }).selectOption("false_positive");
  await expect(caseList.locator("li").filter({ hasText: kumaTitle })).toBeVisible({
    timeout: 15_000,
  });

  await tagBox.getByLabel("现实反馈备注", { exact: true }).fill("复核确认有效排障闭环");
  await tagBox.getByRole("button", { name: "标为有效处置", exact: true }).click();
  await filterPanel.getByLabel("现实反馈标签", { exact: true }).selectOption("valid");
  await expect(caseList.locator("li").filter({ hasText: kumaTitle })).toContainText("有效处置", {
    timeout: 15_000,
  });

  await assertNarrowFit430x932(page);
}
