// Wave 5C end-to-end walkthrough (2026-12-11 T-0130): prod zero-leakage redirect, 3-role isolation
// (0 admin requests & 0 403s), 3-swimlane nodes + semantic SVG Bezier layer (0 inline style), instant
// previewEdgeGuard + backend 409 cycle guard, lineage, 8×8 dispatch -> Stalker/Literature, 430×932 tree.
import { expect, test, type Locator, type Page } from "@playwright/test";
import { ACCOUNTS } from "./accounts.ts";
import { expectFitsHorizontally, recordRequests } from "./servers-kit.ts";
import { signIn } from "./sign-in.ts";
import { createTestUser, openActorPage, type OpenedActor } from "./two-tier-admin-kit.ts";
import { watchForMistakes } from "./watch.ts";
import {
  cleanupWave3GatewayAndRule,
  createIsolatedProject,
  mainNav,
  signInProdMocked,
} from "./wave3-kit.ts";

const TOPOLOGY_ANY_API_RE = /\/api\/v1\/agent-topology/;
const TOPOLOGY_ADMIN_API_RE =
  /\/api\/v1\/agent-topology(?:$|\/(?:dispatch|edges|nodes(?!\/project:[^/]+\/lineage)))/;
const stamp = Date.now().toString(36);

async function createNodeViaDrawer(
  page: Page,
  [name, roleLabel, charter, skills, chip]: readonly [string, RegExp, string, string, string?],
): Promise<void> {
  await page.getByRole("button", { name: "新建职能节点", exact: true }).first().click();
  const d = page.getByRole("dialog", { name: "新建跨工程职能节点" });
  await d.getByLabel("职能节点名称", { exact: true }).fill(name);
  const sel = d.getByLabel("组织职能角色", { exact: true });
  const roleVal = await sel.locator("option").filter({ hasText: roleLabel }).getAttribute("value");
  await sel.selectOption(roleVal ?? "executive");
  if (chip !== undefined) {
    const chips = d.getByRole("group", { name: "企业业务域快捷芯片" });
    await chips.getByRole("button", { name: chip, exact: true }).click();
  }
  await d.getByLabel("职责宪章摘要", { exact: true }).fill(charter);
  await d.getByLabel("公共能力声明（Skill 标签）", { exact: true }).fill(skills);
  await d.getByRole("button", { name: "创建职能节点", exact: true }).click();
  await expect(page.getByRole("dialog", { name: `组织编排 · ${name}` })).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "关闭", exact: true }).last().click();
}

async function pickOpt(d: Locator, label: string, needle: string): Promise<string> {
  const sel = d.getByLabel(label, { exact: true });
  const val = await sel.locator("option").filter({ hasText: needle }).first().getAttribute("value");
  expect(val).toBeTruthy();
  await sel.selectOption(val!);
  return val!;
}

async function linkEdge(
  d: Locator,
  kind: "supervises" | "collaborates",
  from: string,
  to: string,
): Promise<{ fromId: string; toId: string }> {
  await d.getByLabel("连线类型", { exact: true }).selectOption(kind);
  const fromId = await pickOpt(d, "起点节点（上级 / 发起方）", from);
  const toId = await pickOpt(d, "终点节点（下级 / 协同方）", to);
  await d.getByRole("button", { name: "建立拓扑连线", exact: true }).click();
  const arrow = kind === "supervises" ? "→" : "↔";
  await expect(d).toContainText(`${from} ${arrow} ${to}`);
  return { fromId, toId };
}

test.describe.serial("Wave 5C 组织拓扑编排与受控派单闭环（T-0130）", () => {
  test("prod 重定向零泄漏与普通用户零越权挡板", async ({ browser, page, baseURL }) => {
    test.setTimeout(90_000);
    const cleanProd = watchForMistakes(page);
    const prodReqs = recordRequests(page);

    await signInProdMocked(page, ACCOUNTS.main);
    await expect(mainNav(page).getByRole("link", { name: "组织拓扑", exact: true })).toHaveCount(0);
    await page.goto("/agent-topology");
    await expect(page).toHaveURL(/\/apps$/, { timeout: 15_000 });
    expect(prodReqs.filter((r) => TOPOLOGY_ANY_API_RE.test(r.url))).toEqual([]);
    cleanProd();

    const adminCtx = await browser.newContext(baseURL === undefined ? {} : { baseURL });
    let openedViewer: OpenedActor | null = null;
    try {
      const adminPage = await adminCtx.newPage();
      await signIn(adminPage, ACCOUNTS.main);
      const tag = `${stamp}-acl-${String(test.info().retry)}`;
      const viewer = await createTestUser(adminPage, `w5_topo_v_${tag}`, `普通访客 ${tag}`);
      openedViewer = await openActorPage(browser, baseURL, viewer);
      const userReqs = recordRequests(openedViewer.page);
      const userNav = mainNav(openedViewer.page);
      await expect(userNav.getByRole("link", { name: "组织拓扑", exact: true })).toHaveCount(0);
      const before = userReqs.length;
      await openedViewer.page.goto("/agent-topology");
      await expect(openedViewer.page.getByText("需要管理员", { exact: true })).toBeVisible();
      expect(userReqs.slice(before).filter((r) => TOPOLOGY_ANY_API_RE.test(r.url))).toEqual([]);
    } finally {
      openedViewer?.clean();
      await openedViewer?.ctx.close();
      await adminCtx.close();
    }
  });

  test("泳道建树与语义 SVG、防环、只读血缘、受控派单及 430×932 紧凑树", async ({
    browser,
    page,
    baseURL,
  }) => {
    test.setTimeout(180_000);
    const cleanAdmin = watchForMistakes(page);
    await signIn(page, ACCOUNTS.main);

    const tag = `${stamp}-flow-${String(test.info().retry)}`;
    const [execName, leadName, secName, projTitle] = [
      `全局总控-${tag}`,
      `研发域主管-${tag}`,
      `安全合规审查-${tag}`,
      `签章核心工程 ${tag}`,
    ];
    const projAdminActor = await createTestUser(page, `w5_topo_pa_${tag}`, `工程主管 ${tag}`);
    const openedProjAdmin = await openActorPage(browser, baseURL, projAdminActor);
    let createdProjectId: string | null = null;

    try {
      const paPage = openedProjAdmin.page;
      const pa403s: string[] = [];
      paPage.on("response", (res) => {
        if (res.status() === 403 && res.url().includes("/api/v1/")) pa403s.push(res.url());
      });

      const project = await createIsolatedProject(paPage, `w5-sign-${tag}`, projTitle);
      createdProjectId = project.id;
      const entry = {
        entryMode: "subpath",
        subpath: "",
        externalUrl: "",
        icon: "shield",
        description: "签章核心服务",
        category: "产品与研发",
        published: true,
        sortOrder: 0,
      };
      const portalRes = await page.request.put(`/api/v1/portal/admin/apps/${project.id}`, {
        data: entry,
      });
      expect(portalRes.status()).toBe(200);

      await page.goto("/system");
      await mainNav(page).getByRole("link", { name: "组织拓扑", exact: true }).click();
      await expect(page.getByRole("heading", { level: 1, name: "组织拓扑" })).toBeVisible();
      const summaryRegion = page.getByRole("region", { name: "组织拓扑汇总指标" });
      await expect(summaryRegion).toContainText("0 常驻守护进程 · 按需队列唤醒");

      for (const spec of [
        [execName, /^全局总控节点/, "全站变更附测试。", "contract-first, audit-trail"],
        [
          leadName,
          /^业务域主管节点/,
          "单文件限 300 行。",
          "audit-trail, deep-module",
          "产品与研发",
        ],
        [secName, /^安全合规审查节点/, "安全审查核验边界。", "input-guard"],
      ] as const) {
        await createNodeViaDrawer(page, spec);
      }

      const topLane = page.getByRole("region", { name: "顶层 · 全局总控与跨工程横向职能" });
      await expect(topLane).toContainText(execName);
      await expect(page.getByRole("region", { name: "中层 · 业务域主管" })).toContainText(leadName);
      const bottomLane = page.getByRole("region", { name: "底层 · 在册工程叶子节点" });
      await expect(bottomLane).toContainText("产品与研发");
      await expect(bottomLane).toContainText(projTitle);
      await expect(bottomLane).toContainText("静默待命");

      await topLane.getByRole("button", { name: new RegExp(execName) }).click();
      const drawer = page.getByRole("dialog");
      await drawer.getByRole("tab", { name: "拓扑连线", exact: true }).click();

      const { fromId: execId, toId: leadId } = await linkEdge(
        drawer,
        "supervises",
        execName,
        leadName,
      );
      const { toId: projNodeId } = await linkEdge(drawer, "supervises", leadName, projTitle);
      await linkEdge(drawer, "collaborates", secName, projTitle);

      await drawer.getByLabel("连线类型", { exact: true }).selectOption("supervises");
      await pickOpt(drawer, "起点节点（上级 / 发起方）", leadName);
      await pickOpt(drawer, "终点节点（下级 / 协同方）", execName);
      await expect(drawer).toContainText("拓扑守卫预检拦截");
      await expect(drawer).toContainText(`将形成管辖环路：${leadName} → ${execName} → ${leadName}`);
      await expect(
        drawer.getByRole("button", { name: "建立拓扑连线", exact: true }),
      ).toBeDisabled();

      const cycleRes = await page.request.post("/api/v1/agent-topology/edges", {
        data: { fromNodeId: leadId, toNodeId: execId, edgeKind: "supervises" },
      });
      expect(cycleRes.status()).toBe(409);
      expect(((await cycleRes.json()) as { error: { code: string } }).error.code).toBe(
        "topology_cycle_detected",
      );

      const svg = page.getByTestId("topology-edges-svg");
      await expect(svg.locator('path[data-edge-kind="supervises"]')).toHaveCount(2);
      const collabPath = svg.locator('path[data-edge-kind="collaborates"]');
      await expect(collabPath).toHaveAttribute("stroke-dasharray", "4 4");
      expect(await svg.evaluate((el) => el.hasAttribute("style"))).toBe(false);
      const pathsStyled = await svg
        .locator("path")
        .evaluateAll((els) => els.some((e) => e.hasAttribute("style")));
      expect(pathsStyled).toBe(false);
      await expect(summaryRegion).toContainText("L3/4");
      await drawer.getByRole("button", { name: "关闭", exact: true }).last().click();

      await paPage.goto("/projects");
      await expect(
        mainNav(paPage).getByRole("link", { name: "组织拓扑", exact: true }),
      ).toBeVisible();
      await expect(mainNav(paPage).getByRole("link", { name: /^控制芯核/ })).toHaveCount(0);
      const paReqs = recordRequests(paPage);
      await paPage.goto(`/agent-topology?project=${project.id}`);
      await expect(paPage.getByText("工程管理员只读血缘视图", { exact: true })).toBeVisible();
      const ancList = paPage.getByRole("list", { name: "自顶向下规约继承祖先链" });
      await expect(ancList).toContainText(execName);
      await expect(ancList).toContainText(leadName);
      const skillsRegion = paPage.getByRole("region", { name: "生效继承能力标签" });
      for (const skill of ["contract-first", "audit-trail", "deep-module"]) {
        await expect(skillsRegion).toContainText(skill);
      }
      await expect(paPage.getByRole("region", { name: "横向平级协同节点" })).toContainText(secName);
      expect(paReqs.filter((r) => TOPOLOGY_ADMIN_API_RE.test(r.url))).toEqual([]);
      expect(pa403s).toEqual([]);

      await bottomLane.getByRole("button", { name: new RegExp(projTitle) }).click();
      const projDrawer = page.getByRole("dialog", { name: `组织编排 · ${projTitle}` });
      await projDrawer.getByRole("tab", { name: "继承规约链", exact: true }).click();
      const charterRegion = projDrawer.getByRole("region", { name: "合并编译后组织宪章规约" });
      await expect(charterRegion).toContainText(execName);

      await projDrawer.getByRole("tab", { name: "受控派单演练", exact: true }).click();
      await projDrawer.getByLabel("派单发起节点", { exact: true }).selectOption(leadId);
      await projDrawer.getByLabel("派单接收节点", { exact: true }).selectOption(projNodeId);
      await projDrawer
        .getByLabel("事项执行目标", { exact: true })
        .fill(`核查签章导出错误码 ${tag}`);
      await projDrawer.getByRole("button", { name: "编译规约并派发任务", exact: true }).click();

      const receipt = projDrawer.getByRole("region", { name: "受控派单回执" });
      await expect(receipt).toContainText("已投递队列并开卷", { timeout: 15_000 });
      const caseKey = /task:[0-9a-f-]{36}/i.exec(await receipt.innerText())?.[0] ?? "";
      expect(caseKey).not.toBe("");

      await receipt.getByRole("link", { name: "前往待我接球核验" }).click();
      await expect(page).toHaveURL(/\/stalker$/, { timeout: 15_000 });
      await page.getByRole("tab", { name: "工程在途总览", exact: true }).click();
      await page.getByRole("switch", { name: "仅显示未封存事项" }).click();
      const stalkerItems = page.getByRole("list", { name: "在途事项清单" });
      await expect(stalkerItems.locator("li").filter({ hasText: caseKey })).toContainText(
        "来源：agent-topology",
      );

      await page.goto(`/literature?q=${encodeURIComponent(caseKey)}&tab=why`);
      await expect(page.getByRole("list", { name: "文献案卷清单" })).toContainText(caseKey);
      await expect(page.getByRole("region", { name: "L4 回执与核销" })).toContainText(
        "agent-topology.task.dispatched",
      );

      // 2026-12-12：由本用例独立工程管理员会话提交意见，避免跨套件并跑共享 ACCOUNTS.main 触发 FB-09 60s 限频。
      const fbData = { projectId: project.id, type: "bug", text: `待接球徽标核验 ${tag}` };
      const fbRes = await paPage.request.post("/api/v1/feedback", { data: fbData });
      expect(fbRes.status()).toBe(201);
      await page.goto("/agent-topology");
      await expect(bottomLane.getByRole("button", { name: new RegExp(projTitle) })).toContainText(
        "待接球 1",
      );
      await topLane.getByRole("button", { name: new RegExp(secName) }).click();
      const secDrawer = page.getByRole("dialog", { name: `组织编排 · ${secName}` });
      await secDrawer.getByRole("button", { name: "删除职能节点", exact: true }).click();
      await secDrawer.getByRole("button", { name: /^再点一次确认删除/ }).click();
      await expect(secDrawer).toBeHidden();

      await page.setViewportSize({ width: 430, height: 932 });
      await expect
        .poll(async () => (await page.locator("aside").first().boundingBox())?.x ?? 0)
        .toBeLessThanOrEqual(-240);
      const compactTree = page.getByRole("tree", { name: "组织拓扑层级树" });
      await expect(compactTree).toContainText(execName);
      await expect(compactTree).toContainText(projTitle);
      await expectFitsHorizontally(page);
      await page.setViewportSize({ width: 1280, height: 800 });
    } finally {
      openedProjAdmin.clean();
      await openedProjAdmin.ctx.close();
      await cleanupWave3GatewayAndRule(browser, baseURL, null, createdProjectId);
    }
    cleanAdmin();
  });
});
