import { expect, request as apiRequest, type Page } from "@playwright/test";
import { createTestUser } from "./two-tier-admin-kit.ts";
import { createIsolatedProject } from "./wave3-kit.ts";

/**
 * Wave 5A 文献馆三层同心圆事项分类与 OCEL 2.0 多锚点端到端种子数据构造套件
 * （2026-12-12 T-0126，单文件 ≤ 300 行）。
 */

export interface SeededTaxonomyScenario {
  salesProject: { id: string; slug: string; displayName: string };
  rdProject: { id: string; slug: string; displayName: string };
  tokenSecret: string;
  contractId: string;
  salesCorrKey: string;
  salesCaseId: string;
  salesCaseTitle: string;
  crossCaseTitle: string;
  feedbackCaseKey: string;
  promotedTitle: string;
  activeMarkovKey: string;
  closedMarkovKey: string;
  collabUser: Awaited<ReturnType<typeof createTestUser>>;
  projAdminUser: Awaited<ReturnType<typeof createTestUser>>;
}

async function setProjectPortalCategory(
  page: Page,
  projectId: string,
  category: string,
): Promise<void> {
  const listRes = await page.request.get("/api/v1/portal/admin/apps");
  expect(listRes.status()).toBe(200);
  const listBody = (await listRes.json()) as {
    apps?: Array<{
      projectId: string;
      entry: {
        entryMode: "subpath" | "external";
        subpath: string;
        externalUrl: string;
        icon: string;
        description: string;
        published: boolean;
        sortOrder: number;
      };
    }>;
  };
  const current = listBody.apps?.find((item) => item.projectId === projectId)?.entry;
  expect(current).toBeDefined();
  const putRes = await page.request.put(`/api/v1/portal/admin/apps/${projectId}`, {
    data: {
      entryMode: current!.entryMode,
      subpath: current!.subpath,
      externalUrl: current!.externalUrl,
      icon: current!.icon,
      description: current!.description,
      category,
      published: current!.published,
      sortOrder: current!.sortOrder,
    },
  });
  expect(putRes.status(), await putRes.text()).toBe(200);
}

export async function seedTaxonomyScenario(
  page: Page,
  tag: string,
): Promise<SeededTaxonomyScenario> {
  const salesProject = await createIsolatedProject(page, `w5-sales-${tag}`, `销售合同工程 ${tag}`);
  const rdProject = await createIsolatedProject(page, `w5-rd-${tag}`, `核心研发工程 ${tag}`);

  await setProjectPortalCategory(page, salesProject.id, "销售与合同");

  // 为销售工程配置一名工程管理员与一名普通研发协作者（验证两级管理员分类校准门禁）。
  const projAdminUser = await createTestUser(page, `w5_padmin_${tag}`, `工程主管 ${tag}`);
  const collabUser = await createTestUser(page, `w5_collab_${tag}`, `研发成员 ${tag}`);

  const meRes = await page.request.get("/api/v1/auth/me");
  expect(meRes.status()).toBe(200);
  const sysAdminId = ((await meRes.json()) as { user: { id: string } }).user.id;

  const setAdmins = await page.request.put(`/api/v1/projects/${salesProject.id}/admins`, {
    data: { userIds: [sysAdminId, projAdminUser.id] },
  });
  expect(setAdmins.status()).toBe(200);

  const setCollabs = await page.request.put(`/api/v1/projects/${salesProject.id}/collaborators`, {
    data: { userIds: [collabUser.id] },
  });
  expect(setCollabs.status()).toBe(200);

  // 签发 nx_lit_ 信号源令牌并经 R223 标准入口上报携带 OCEL 2.0 多锚点对象的案卷。
  const tokRes = await page.request.post("/api/v1/literature/tokens", {
    data: {
      source: "kuma-bridge",
      name: `分类实证令牌-${tag}`,
      defaultProjectId: null,
      rateLimitPerMinute: null,
      dailyLimit: null,
    },
  });
  expect(tokRes.status()).toBe(201);
  const tokenSecret = ((await tokRes.json()) as { secret: string }).secret;

  const contractId = `CTR-2026-089-${tag}`;
  const salesCorrKey = `contract:sync:${tag}`;
  const salesCaseTitle = `华东区年度框架合同对账同步 ${tag}`;

  const salesIngest = await page.request.post("/api/v1/literature/ingest", {
    headers: { Authorization: `Bearer ${tokenSecret}` },
    data: {
      source: "kuma-bridge",
      externalId: `sales-1:${tag}`,
      kind: "crm.contract.synced",
      severity: "info",
      correlationKey: salesCorrKey,
      projectSlug: salesProject.slug,
      title: salesCaseTitle,
      summary: "合同条款与开票里程碑核对入卷",
      objects: [
        { objectType: "external", objectId: contractId, label: "年度销售主合同" },
        { objectType: "host", objectId: "edge-node-01", label: "边缘网关节点" },
      ],
    },
  });
  expect(salesIngest.status()).toBe(201);
  const salesCaseId = ((await salesIngest.json()) as { caseId: string }).caseId;

  // 第二宗跨工程网关案卷，挂载同一外部合同号（验证点击 OCEL 芯片跨案卷反查）。
  const crossCaseTitle = `边缘网关合同回执通道巡检 ${tag}`;
  const crossIngest = await page.request.post("/api/v1/literature/ingest", {
    headers: { Authorization: `Bearer ${tokenSecret}` },
    data: {
      source: "kuma-bridge",
      externalId: `cross-1:${tag}`,
      kind: "gateway.contract.heartbeat",
      severity: "info",
      correlationKey: `edge:contract:${tag}`,
      hostNode: "edge-node-01",
      title: crossCaseTitle,
      objects: [{ objectType: "external", objectId: contractId, label: "年度销售主合同" }],
    },
  });
  expect(crossIngest.status()).toBe(201);

  // 研发工程用户意见案卷（自动归入「产品与研发」×「纠偏」；2026-12-12：由独立测试账号会话提交，避开共享 ACCOUNTS.main 60s 限频）。
  const fbUser = await createTestUser(page, `w5_fb_${tag}`, `意见提交人 ${tag}`);
  const setRdCollabs = await page.request.put(`/api/v1/projects/${rdProject.id}/collaborators`, {
    data: { userIds: [fbUser.id] },
  });
  expect(setRdCollabs.status()).toBe(200);
  const fbApi = await apiRequest.newContext({ baseURL: new URL(page.url()).origin });
  let fbId = "";
  try {
    const fbLogin = await fbApi.post("/api/v1/auth/login", {
      data: { username: fbUser.username, password: fbUser.password },
    });
    expect(fbLogin.status()).toBe(200);
    const feedbackText = `账期汇总表导出列顺序偏差反馈 ${tag}`;
    const fbRes = await fbApi.post("/api/v1/feedback", {
      data: { projectId: rdProject.id, type: "bug", text: feedbackText },
    });
    expect(fbRes.status()).toBe(201);
    fbId = ((await fbRes.json()) as { item: { id: string } }).item.id;
  } finally {
    await fbApi.dispose();
  }
  const feedbackCaseKey = `feedback:${fbId}`;

  // 常规演进案卷在途遭遇 critical 服务掉线（自动由「演进」单调升格为「应急」）。
  const promotedCorrKey = `rd:release:${tag}`;
  const promotedTitle = `灰度版本交付健康巡检 ${tag}`;
  const initEvo = await page.request.post("/api/v1/literature/ingest", {
    headers: { Authorization: `Bearer ${tokenSecret}` },
    data: {
      source: "kuma-bridge",
      externalId: `evo-1:${tag}`,
      kind: "release.canary.started",
      severity: "info",
      correlationKey: promotedCorrKey,
      projectSlug: rdProject.slug,
      title: promotedTitle,
    },
  });
  expect(initEvo.status()).toBe(201);

  const downEscalation = await page.request.post("/api/v1/literature/ingest", {
    headers: { Authorization: `Bearer ${tokenSecret}` },
    data: {
      source: "kuma-bridge",
      externalId: `evo-2:${tag}`,
      kind: "kuma.service.down",
      severity: "critical",
      correlationKey: promotedCorrKey,
      projectSlug: rdProject.slug,
      hostNode: "edge-node-01",
      title: `${promotedTitle} 探活失败`,
    },
  });
  expect(downEscalation.status()).toBe(201);

  // 构造 Stalker 8×8 闭合宣告样本 + 在途承诺样本，使吸收马尔可夫 N=(I-Q)^(-1) 实证可算。
  const closedKey = `w5-closed:${tag}`;
  const closedMarkovTitle = `已封存言行步基线案卷 ${tag}`;
  for (const s of [
    {
      seq: "1",
      toState: "opinion",
      direction: "peer",
      title: closedMarkovTitle,
      summary: "登记诉求",
    },
    {
      seq: "2",
      toState: "pledge",
      direction: "peer",
      deadlineAt: new Date(Date.now() + 3_600_000).toISOString(),
      summary: "立约排期",
    },
    { seq: "3", toState: "report", direction: "up", summary: "提交验证报告" },
    {
      seq: "4",
      toState: "declare",
      direction: "down",
      resolution: "completed",
      summary: "验收宣告封存",
    },
  ]) {
    const r = await page.request.post("/api/v1/stalker/steps", {
      data: {
        correlationKey: closedKey,
        projectId: rdProject.id,
        toState: s.toState,
        direction: s.direction,
        summary: s.summary,
        idempotencyKey: `${closedKey}:${s.seq}`,
        ...(s.title === undefined ? {} : { title: s.title }),
        ...(s.deadlineAt === undefined ? {} : { deadlineAt: s.deadlineAt }),
        ...(s.resolution === undefined ? {} : { resolution: s.resolution }),
      },
    });
    expect(r.status()).toBe(201);
  }

  const activeKey = `w5-active:${tag}`;
  const activeMarkovTitle = `在途履约马尔可夫预测案卷 ${tag}`;
  for (const s of [
    {
      seq: "1",
      toState: "opinion",
      direction: "peer",
      title: activeMarkovTitle,
      summary: "提交优化建议",
    },
    {
      seq: "2",
      toState: "pledge",
      direction: "peer",
      deadlineAt: new Date(Date.now() + 7_200_000).toISOString(),
      summary: "承诺两小时内交付",
    },
  ]) {
    const r = await page.request.post("/api/v1/stalker/steps", {
      data: {
        correlationKey: activeKey,
        projectId: rdProject.id,
        toState: s.toState,
        direction: s.direction,
        summary: s.summary,
        idempotencyKey: `${activeKey}:${s.seq}`,
        ...(s.title === undefined ? {} : { title: s.title }),
        ...(s.deadlineAt === undefined ? {} : { deadlineAt: s.deadlineAt }),
      },
    });
    expect(r.status()).toBe(201);
  }

  return {
    salesProject,
    rdProject,
    tokenSecret,
    contractId,
    salesCorrKey,
    salesCaseId,
    salesCaseTitle,
    crossCaseTitle,
    feedbackCaseKey,
    promotedTitle,
    activeMarkovKey: activeKey,
    closedMarkovKey: closedKey,
    collabUser,
    projAdminUser,
  };
}
