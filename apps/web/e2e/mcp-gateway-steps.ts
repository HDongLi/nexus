import { expect, type Page } from "@playwright/test";
import {
  GLOBAL_UPSTREAM_SECRET,
  callGatewayRpcJson,
  mainNav,
  type E2eHttpMcpUpstream,
} from "./mcp-gateway-kit.ts";
import { createTestUser, type TestActor } from "./two-tier-admin-kit.ts";

/**
 * 能力网关端到端步骤封装：系统管理员全局可信目录配置与外部 BYOA JSON-RPC 全链路校验（2026-12-11 T-0128；严守 ≤ 300 行）。
 */

export interface SeededGatewayActors {
  projAdmin: TestActor;
  otherProjId: string;
}

export async function runSystemAdminCatalogFlow(
  page: Page,
  upstream: E2eHttpMcpUpstream,
  tag: string,
  slugs: { skillSlug: string; globalHttpSlug: string; globalStdioSlug: string },
): Promise<SeededGatewayActors> {
  const devLinks = mainNav(page)
    .locator("div")
    .filter({ has: page.getByText("开发", { exact: true }) })
    .getByRole("link");
  await expect(devLinks.first()).toHaveText("工作台");
  await mainNav(page).getByRole("link", { name: "能力网关", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "能力网关" })).toBeVisible();

  const tabList = page.getByRole("tablist", { name: "能力网关管理视图" });
  const projTab = tabList.getByRole("tab", { name: "工程能力与外部接入" });
  const catTab = tabList.getByRole("tab", { name: "全局可信目录" });
  expect(await projTab.evaluate((el) => getComputedStyle(el).boxShadow)).toBe("none");
  expect(await catTab.evaluate((el) => getComputedStyle(el).boxShadow)).toBe("none");

  await catTab.click();
  await page.getByRole("button", { name: "新建全局 Skill" }).click();
  const gSkillDlg = page.getByRole("dialog", { name: "新建全局可信 Skill" });
  await gSkillDlg.getByLabel("短名（slug）").fill(slugs.skillSlug);
  await gSkillDlg.getByLabel("标题").fill(`全局审查规约 ${tag}`);
  await gSkillDlg.getByLabel("SKILL.md 正文").fill("# Global Baseline\n遵守契约驱动。");
  await gSkillDlg.getByRole("button", { name: "保存 Skill" }).click();
  await expect(gSkillDlg).toBeHidden({ timeout: 15_000 });

  await page.getByRole("button", { name: "新建全局 MCP" }).click();
  const gHttpDlg = page.getByRole("dialog", { name: "新建全局可信 MCP 服务" });
  await gHttpDlg.getByLabel("短名（slug）").fill(slugs.globalHttpSlug);
  await gHttpDlg.getByLabel("标题").fill(`全局共享工具源 ${tag}`);
  await gHttpDlg.getByLabel("远端 HTTP 端点 URL").fill(upstream.globalMcpUrl);
  await gHttpDlg.getByLabel("上游代持认证密钥（可选）").fill(GLOBAL_UPSTREAM_SECRET);
  await gHttpDlg.getByRole("button", { name: "保存 MCP 服务" }).click();
  await expect(gHttpDlg).toBeHidden({ timeout: 15_000 });

  await page.getByRole("button", { name: "新建全局 MCP" }).click();
  const gStdioDlg = page.getByRole("dialog", { name: "新建全局可信 MCP 服务" });
  await gStdioDlg.getByLabel("短名（slug）").fill(slugs.globalStdioSlug);
  await gStdioDlg.getByLabel("标题").fill(`本机受控工具 ${tag}`);
  await gStdioDlg.getByRole("button", { name: "本机 OpenHands 受控 stdio" }).click();
  await gStdioDlg.getByLabel("启动命令（command）").fill("node");
  await gStdioDlg.getByLabel("命令参数（每行一项，可选）").fill("local-mcp.js");
  await gStdioDlg.getByLabel("透传环境变量名白名单（逗号分隔，可选）").fill("TOOL_TOKEN");
  await gStdioDlg.getByRole("button", { name: "保存 MCP 服务" }).click();
  await expect(gStdioDlg).toBeHidden({ timeout: 15_000 });

  await page.reload();
  await page.getByRole("tab", { name: "全局可信目录" }).click();
  await expect(page.getByRole("list", { name: "全局可信 MCP 清单" })).toContainText(
    "代持密钥 ••••9941",
  );
  expect(await page.locator("body").innerText()).not.toContain(GLOBAL_UPSTREAM_SECRET);

  const projAdmin = await createTestUser(page, `gw_padmin_${tag}`, `工程主管 ${tag}`);
  const otherProjRes = await page.request.post("/api/v1/projects", {
    data: { slug: `gw-other-${tag}`, displayName: `他辖只读工程 ${tag}` },
  });
  expect(otherProjRes.status()).toBe(201);
  const otherProjId = ((await otherProjRes.json()) as { project: { id: string } }).project.id;
  const grpRes = await page.request.post("/api/v1/groups", {
    data: { name: `只读可见组-${tag}`, memberIds: [projAdmin.id] },
  });
  const grpId = ((await grpRes.json()) as { group: { id: string } }).group.id;
  await page.request.put(`/api/v1/groups/${grpId}/projects`, {
    data: { projectIds: [otherProjId] },
  });

  return { projAdmin, otherProjId };
}

export async function runByoaTokenRpcAndRevokeFlow(
  pPage: Page,
  projectSlug: string,
  slugs: {
    skillSlug: string;
    globalHttpSlug: string;
    globalStdioSlug: string;
    projHttpSlug: string;
  },
): Promise<void> {
  const tokPanel = pPage.getByRole("region", { name: "外部自带 AI 网关令牌" });
  await tokPanel.getByLabel("令牌名称").fill("本地 IDE 客户端");
  await tokPanel.getByLabel("每分钟限频").fill("60");
  await tokPanel.getByLabel("有效期").selectOption("30d");
  await tokPanel.getByRole("button", { name: "签发网关令牌" }).click();

  const revealRegion = tokPanel.getByRole("region", { name: "一次性令牌明文揭示卡" });
  await expect(revealRegion).toBeVisible({ timeout: 15_000 });
  const rawSecret = (await revealRegion.getByLabel("一次性令牌明文").innerText()).trim();
  expect(rawSecret.startsWith("nxgw_")).toBe(true);
  await revealRegion.getByRole("button", { name: "复制 mcpServers 配置" }).click();

  const snippetJson = JSON.parse(
    await revealRegion.getByLabel("标准 mcpServers 配置片段").innerText(),
  ) as {
    mcpServers: Record<string, { type: string; url: string; headers: Record<string, string> }>;
  };
  const serverCfg = snippetJson.mcpServers[`nexus-${projectSlug}`];
  expect(serverCfg?.type).toBe("http");
  expect(serverCfg?.headers.Authorization).toBe(`Bearer ${rawSecret}`);

  await revealRegion.getByRole("button", { name: "我已保存，关闭明文揭示" }).click();
  await expect(revealRegion).toHaveCount(0);
  expect(await pPage.locator("body").innerText()).not.toContain(rawSecret);
  await expect(tokPanel.getByLabel("标准 mcpServers 配置片段")).toContainText(
    "<在此粘贴已签发的 nxgw_ 令牌>",
  );

  const rpcUrl = serverCfg!.url;
  const rpcHeaders = serverCfg!.headers;

  const initRpc = await callGatewayRpcJson(pPage.request, rpcUrl, rpcHeaders, {
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18" },
  });
  expect(initRpc.status).toBe(200);

  const notifRpc = await callGatewayRpcJson(pPage.request, rpcUrl, rpcHeaders, {
    method: "notifications/initialized",
  });
  expect(notifRpc.status).toBe(202);
  expect(notifRpc.rawText).toBe("");

  const promptGet = await callGatewayRpcJson(pPage.request, rpcUrl, rpcHeaders, {
    id: 2,
    method: "prompts/get",
    params: { name: slugs.skillSlug },
  });
  expect(promptGet.rawText).toContain("Project Custom Review");

  const toolsList = await callGatewayRpcJson(pPage.request, rpcUrl, rpcHeaders, {
    id: 3,
    method: "tools/list",
  });
  expect(toolsList.rawText).toContain(`${slugs.globalHttpSlug}__echo_ping`);
  expect(toolsList.rawText).toContain(`${slugs.projHttpSlug}__proj_status`);
  expect(toolsList.rawText).not.toContain(`${slugs.globalStdioSlug}__`);

  const callGlobal = await callGatewayRpcJson(pPage.request, rpcUrl, rpcHeaders, {
    id: 4,
    method: "tools/call",
    params: { name: `${slugs.globalHttpSlug}__echo_ping`, arguments: { note: "e2e-ok" } },
  });
  expect(callGlobal.rawText).toContain("global_ok:e2e-ok");
  expect(callGlobal.rawText).not.toContain(GLOBAL_UPSTREAM_SECRET);

  const callProject = await callGatewayRpcJson(pPage.request, rpcUrl, rpcHeaders, {
    id: 5,
    method: "tools/call",
    params: { name: `${slugs.projHttpSlug}__proj_status`, arguments: { env: "dev" } },
  });
  expect(callProject.rawText).toContain("project_ok:dev");

  const callRedacted = await callGatewayRpcJson(pPage.request, rpcUrl, rpcHeaders, {
    id: 6,
    method: "tools/call",
    params: { name: `${slugs.globalHttpSlug}__dump_fixture_key`, arguments: {} },
  });
  expect(callRedacted.rawText).toContain("[REDACTED:private-key-block]");
  expect(callRedacted.rawText).not.toContain("FAKE_E2E_FIXTURE_KEY_MATERIAL");

  const tokList = tokPanel.getByRole("list", { name: "已签发网关令牌清单" });
  await expect(tokList).toContainText(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);

  await tokList.getByRole("button", { name: "吊销", exact: true }).click();
  await tokList.getByRole("button", { name: /^确认吊销/ }).click();
  await expect(tokPanel.getByText("本工程尚未签发外部 AI 接入令牌。")).toBeVisible({
    timeout: 15_000,
  });

  const afterRevoke = await callGatewayRpcJson(pPage.request, rpcUrl, rpcHeaders, {
    id: 7,
    method: "ping",
  });
  expect(afterRevoke.status).toBe(401);

  // 显式清除代持密钥与两步确认删除工程自定义项闭环
  const srvRow = pPage
    .getByRole("list", { name: "工程专属 MCP 清单" })
    .locator("li")
    .filter({ hasText: slugs.projHttpSlug });
  await srvRow.getByRole("button", { name: "编辑", exact: true }).click();
  const clearDlg = pPage.getByRole("dialog", { name: "编辑工程远端 MCP 服务" });
  await clearDlg.getByRole("switch", { name: "清除已存代持密钥" }).click();
  await clearDlg.getByRole("button", { name: "保存 MCP 服务" }).click();
  await expect(clearDlg).toBeHidden({ timeout: 15_000 });
  await expect(srvRow).toContainText("无代持密钥");

  await srvRow.getByRole("button", { name: "删除", exact: true }).click();
  await srvRow.getByRole("button", { name: /^确认删除/ }).click();
  await expect(srvRow).toHaveCount(0);

  const skillRow = pPage
    .getByRole("list", { name: "工程专属 Skill 清单" })
    .locator("li")
    .filter({ hasText: slugs.skillSlug });
  await skillRow.getByRole("button", { name: "删除", exact: true }).click();
  await skillRow.getByRole("button", { name: /^确认删除/ }).click();
  await expect(skillRow).toHaveCount(0);
}
