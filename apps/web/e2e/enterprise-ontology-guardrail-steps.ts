import { expect, type Page } from "@playwright/test";
import { GUARDRAIL_UPSTREAM_SECRET } from "./enterprise-ontology-guardrail-kit.ts";
import { assertNarrowFit430x932, mainNav } from "./wave3-kit.ts";

/**
 * Wave 7 端到端前半程步骤（2026-12-12 T-0138，单文件 ≤ 200 行）：
 * /mcp-gateway 高危服务登记与令牌签发 -> /agent-topology 接球 SLA 配置与继承派单 -> /ontology 物化漫游与文献穿透。
 */

export interface GuardrailProjectRef {
  readonly id: string;
  readonly slug: string;
  readonly displayName: string;
}

export async function setupCriticalMcpAndToken(
  page: Page,
  projectId: string,
  tag: string,
  mcpUrl: string,
): Promise<{ srvSlug: string; rpcUrl: string; rpcHeaders: Record<string, string> }> {
  const srvSlug = `w7-ledger-${tag}`;
  await page.goto(`/mcp-gateway?project=${projectId}`);
  await page.getByRole("button", { name: "新建远端 MCP" }).click();
  const srvDlg = page.getByRole("dialog", { name: "新建工程远端 MCP 服务" });
  await srvDlg.getByLabel("短名（slug）").fill(srvSlug);
  await srvDlg.getByLabel("标题").fill(`高危账本服务 ${tag}`);
  await srvDlg.getByLabel("远端 HTTP 端点 URL").fill(mcpUrl);
  await srvDlg.getByLabel("上游代持认证密钥（可选）").fill(GUARDRAIL_UPSTREAM_SECRET);
  await srvDlg.getByLabel("客观物理可变性（mutability）").selectOption("critical_write");
  const targetGrp = srvDlg.getByRole("group", { name: "关联客观实体类型" });
  await targetGrp.getByRole("button", { name: "工程", exact: true }).click();
  await targetGrp.getByRole("button", { name: "外部实体", exact: true }).click();
  await srvDlg.getByRole("button", { name: "保存 MCP 服务" }).click();
  await expect(srvDlg).toBeHidden({ timeout: 15_000 });
  await expect(page.getByRole("list", { name: "工程专属 MCP 清单" })).toContainText("高危关键写");

  const tokPanel = page.getByRole("region", { name: "外部自带 AI 网关令牌" });
  await tokPanel.getByLabel("令牌名称").fill(`护栏测试令牌-${tag}`);
  await tokPanel.getByRole("button", { name: "签发网关令牌" }).click();
  const revealCard = tokPanel.getByRole("region", { name: "一次性令牌明文揭示卡" });
  await expect(revealCard).toBeVisible({ timeout: 15_000 });
  const rawToken = (await revealCard.getByLabel("一次性令牌明文").innerText()).trim();
  expect(rawToken.startsWith("nxgw_")).toBe(true);
  const rpcUrl = `${new URL(page.url()).origin}/api/v1/mcp-gateway/rpc`;
  return { srvSlug, rpcUrl, rpcHeaders: { Authorization: `Bearer ${rawToken}` } };
}

export async function setupTopologyRoleAndDispatchSla(
  page: Page,
  project: GuardrailProjectRef,
  tag: string,
): Promise<{ roleName: string }> {
  const roleName = `账本督导官-${tag}`;
  await page.goto("/agent-topology");
  await page.getByRole("button", { name: "新建职能节点", exact: true }).first().click();
  const nodeDlg = page.getByRole("dialog", { name: "新建跨工程职能节点" });
  await nodeDlg.getByLabel("职能节点名称", { exact: true }).fill(roleName);
  await nodeDlg.getByLabel("岗位接球时限（秒，可选）", { exact: true }).fill("600");
  await nodeDlg.getByRole("button", { name: "创建职能节点", exact: true }).click();
  const editDlg = page.getByRole("dialog", { name: `组织编排 · ${roleName}` });
  await expect(editDlg).toBeVisible({ timeout: 15_000 });

  await editDlg.getByRole("tab", { name: "拓扑连线", exact: true }).click();
  const fromSel = editDlg.getByLabel("起点节点（上级 / 发起方）", { exact: true });
  const roleNodeId = await fromSel
    .locator("option")
    .filter({ hasText: roleName })
    .first()
    .getAttribute("value");
  const toSel = editDlg.getByLabel("终点节点（下级 / 协同方）", { exact: true });
  const projNodeId = await toSel
    .locator("option")
    .filter({ hasText: project.displayName })
    .first()
    .getAttribute("value");
  expect(roleNodeId && projNodeId).toBeTruthy();
  await fromSel.selectOption(roleNodeId!);
  await toSel.selectOption(projNodeId!);
  await editDlg.getByRole("button", { name: "建立拓扑连线", exact: true }).click();
  await expect(editDlg).toContainText(`${roleName} → ${project.displayName}`);

  await editDlg.getByRole("tab", { name: "受控派单演练", exact: true }).click();
  await editDlg.getByLabel("派单发起节点", { exact: true }).selectOption(roleNodeId!);
  await editDlg.getByLabel("派单接收节点", { exact: true }).selectOption(projNodeId!);
  await expect(editDlg.getByRole("status")).toContainText("600 秒（10 分钟）");
  await editDlg.getByLabel("事项执行目标", { exact: true }).fill(`验证客观接球 SLA 继承 ${tag}`);
  await editDlg.getByRole("button", { name: "编译规约并派发任务", exact: true }).click();
  await expect(editDlg.getByRole("region", { name: "受控派单回执" })).toContainText(
    "继承岗位接球 SLA：600 秒（10 分钟）",
    { timeout: 15_000 },
  );
  await editDlg.getByRole("button", { name: "关闭", exact: true }).last().click();
  await expect(page.getByRole("region", { name: "顶层 · 全局总控与跨工程横向职能" })).toContainText(
    "接球 SLA 600 秒（10 分钟）",
  );
  return { roleName };
}

export async function verifyOntologyTraversalAndDeepLink(
  page: Page,
  project: GuardrailProjectRef,
  roleName: string,
  srvSlug: string,
): Promise<string> {
  const projectUri = `nx://project/${project.id}`;
  await mainNav(page).getByRole("link", { name: "企业本体", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "企业本体" })).toBeVisible();
  await expect(page.getByRole("region", { name: "本体规模与关系分布摘要" })).toContainText(
    "exposes_tool",
  );
  await page.getByLabel("关键词或 nx:// URI", { exact: true }).fill(project.id);
  const objList = page.getByRole("list", { name: "企业本体对象清单" });
  await expect(objList).toContainText(projectUri, { timeout: 15_000 });
  await objList.locator("button").filter({ hasText: projectUri }).first().click();

  const detailPanel = page.getByRole("region", { name: "本体对象详情" });
  await expect(detailPanel).toContainText(projectUri);
  const outRegion = detailPanel.getByRole("region", { name: "一跳出边 O2O 关系" });
  await expect(outRegion).toContainText(srvSlug, { timeout: 15_000 });
  await outRegion.locator("button").filter({ hasText: srvSlug }).click();
  await expect(detailPanel).toContainText("nx://mcp_server/");
  await expect(detailPanel.getByRole("region", { name: "客观属性事实" })).toContainText(
    "高危关键写 (critical_write)",
  );
  await expect(detailPanel.getByRole("region", { name: "状态快照时间线" })).toContainText(
    /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/,
  );

  const inRegion = detailPanel.getByRole("region", { name: "一跳入边 O2O 关系" });
  await expect(inRegion).toContainText(projectUri, { timeout: 15_000 });
  await inRegion.locator("button").filter({ hasText: projectUri }).first().click();
  await expect(detailPanel).toContainText(projectUri);
  await expect(outRegion).toContainText(roleName, { timeout: 15_000 });
  await outRegion.locator("button").filter({ hasText: roleName }).first().click();
  await expect(detailPanel).toContainText("nx://agent_role/");
  await expect(detailPanel.getByRole("region", { name: "客观属性事实" })).toContainText(
    "600 秒（10 分钟）",
  );
  await assertNarrowFit430x932(page);

  await detailPanel.getByRole("link", { name: "前往文献馆查关联案卷" }).click();
  await expect(page).toHaveURL(/\/literature\?objectUri=nx%3A%2F%2Fagent_role%2F/);
  await expect(page.getByRole("status", { name: "当前锚点筛选" })).toContainText(
    "nx://agent_role/",
  );
  return projectUri;
}
