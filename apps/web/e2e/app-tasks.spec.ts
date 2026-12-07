// 工程详情页「应用任务投递令牌」管理面板与真实投递闭环端到端走查（规格 AT-18，设计 P4，2026-12-07 W3-P4-FE）。
import { expect, test, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { expectFitsHorizontally } from "./servers-kit.ts";
import { signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

async function postAppTask(
  browser: Browser,
  baseURL: string,
  secret: string,
  body: { text: string; priority?: "low" | "normal" | "high"; dedupeKey?: string },
): Promise<{ status: number; json: unknown }> {
  // 使用无会话 Cookie 的干净上下文，验证仅凭 Bearer 令牌即可直投队列（AT-10、AT-12）。
  const ctx = await browser.newContext({ baseURL });
  try {
    const res = await ctx.request.post("/api/v1/app-tasks", {
      headers: { authorization: `Bearer ${secret}` },
      data: body,
    });
    return { status: res.status(), json: await res.json() };
  } finally {
    await ctx.close();
  }
}

async function createProject(
  request: APIRequestContext,
  slug: string,
  displayName: string,
): Promise<string> {
  const made = await request.post("/api/v1/projects", {
    data: { slug, displayName },
  });
  expect(made.status()).toBe(201);
  return ((await made.json()) as { project: { id: string } }).project.id;
}

async function storageContains(page: Page, needle: string): Promise<boolean> {
  return page.evaluate((secret) => {
    const check = (store: Storage): boolean => {
      for (let i = 0; i < store.length; i += 1) {
        const key = store.key(i);
        if (key === null) continue;
        if (key.includes(secret) || (store.getItem(key) ?? "").includes(secret)) return true;
      }
      return false;
    };
    return check(window.localStorage) || check(window.sessionStorage);
  }, needle);
}

test.describe("应用任务投递令牌管理面板（AT-18）", () => {
  test("管理员签发、复制一次性明文、实弹投递在队列页可见来源、编辑与两步轮换吊销", async ({
    page,
    browser,
  }) => {
    test.setTimeout(90_000);
    const clean = watchForMistakes(page);
    await signIn(page);

    const stamp = Date.now().toString(36);
    const projectId = await createProject(page.request, `e2e-at-${stamp}`, "应用投递走查工程");
    await page.goto(`/projects/${projectId}`);
    await expect(page.getByRole("heading", { level: 1, name: "应用投递走查工程" })).toBeVisible({
      timeout: 15_000,
    });

    const panel = page.getByRole("region", { name: "应用任务投递令牌" });
    await expect(panel).toBeVisible({ timeout: 15_000 });

    // 验证落位在「克隆」与「危险动作」之间（AT-18）。
    const orderOk = await page.evaluate(() => {
      const clone = document.querySelector('section[aria-label="克隆"]');
      const appTasks = document.querySelector('section[aria-label="应用任务投递令牌"]');
      const danger = document.querySelector('section[aria-label="删除工程"]');
      if (clone === null || appTasks === null || danger === null) return false;
      return (
        Boolean(clone.compareDocumentPosition(appTasks) & Node.DOCUMENT_POSITION_FOLLOWING) &&
        Boolean(appTasks.compareDocumentPosition(danger) & Node.DOCUMENT_POSITION_FOLLOWING)
      );
    });
    expect(orderOk, "应用任务投递令牌面板应位于「克隆」与「危险动作」之间").toBe(true);

    // 展开接入示例：仅含当前源地址与 <你的令牌> 占位，不含服务器路径或 .jsonl（AT-04、AT-18）。
    await panel.getByText("接入示例", { exact: true }).click();
    const origin = new URL(page.url()).origin;
    await expect(panel).toContainText(`POST ${origin}/api/v1/app-tasks`);
    await expect(panel).toContainText("Authorization: Bearer <你的令牌>");
    await expect(panel.getByRole("button", { name: "复制示例", exact: true })).toBeVisible();
    const panelText = await panel.innerText();
    expect(panelText).not.toContain(".jsonl");
    expect(panelText).not.toMatch(/\/Users\/|C:\\|DATA_DIR/);

    // 签发第一枚令牌（使用默认 10 次/分、100 条/日）。
    await panel.getByRole("button", { name: "签发令牌" }).click();
    const issueDialog = page.getByRole("dialog", { name: "签发应用任务令牌" });
    await expect(issueDialog).toBeVisible();
    await expect(issueDialog.getByLabel("每分钟限频（次/分）")).toHaveValue("10");
    await expect(issueDialog.getByLabel("每日限额（条/日）")).toHaveValue("100");
    await issueDialog.getByLabel("名称", { exact: true }).fill("生产投递机器人");
    await issueDialog.getByRole("button", { name: "签发令牌", exact: true }).click();
    await expect(issueDialog).toBeHidden({ timeout: 15_000 });

    // 一次性明文 Notice 展示明文与复制钮，且明文绝不进 localStorage/sessionStorage。
    const secretEl = panel.getByTestId("app-tasks-revealed-secret");
    await expect(secretEl).toBeVisible({ timeout: 15_000 });
    await expect(panel).toContainText("明文仅显示这一次，关闭或刷新后无法再次查看");
    const secret1 = (await secretEl.innerText()).trim();
    expect(secret1).toMatch(/^nx_task_/);
    expect(secret1).toHaveLength(51);
    await expect(panel.getByRole("button", { name: "复制令牌", exact: true })).toBeVisible();
    expect(await storageContains(page, secret1)).toBe(false);

    // 收起后明文消失，列表行展示前缀掩码、默认限频与「尚未使用」。
    await panel.getByRole("button", { name: "我已保存，收起", exact: true }).click();
    await expect(secretEl).toHaveCount(0);
    const list = panel.getByRole("list", { name: "应用任务令牌清单" });
    const row1 = list.getByRole("listitem", { name: "应用任务令牌 生产投递机器人" });
    await expect(row1).toBeVisible({ timeout: 15_000 });
    await expect(row1).toContainText(`${secret1.slice(0, 14)}…`);
    await expect(row1).toContainText("10 次/分 · 今日 0/100");
    await expect(row1).toContainText("尚未使用");

    // 409 同工程重名（大小写无关）在弹窗内以带请求号的 Notice 常显。
    await panel.getByRole("button", { name: "签发令牌" }).click();
    await expect(issueDialog).toBeVisible();
    await issueDialog.getByLabel("名称", { exact: true }).fill("生产投递机器人");
    await issueDialog.getByRole("button", { name: "签发令牌", exact: true }).click();
    await expect(issueDialog.getByRole("alert").first()).toContainText("令牌名称已被占用", {
      timeout: 15_000,
    });
    await expect(issueDialog).toContainText("请求号");
    await issueDialog.getByRole("button", { name: "取消", exact: true }).click();
    await expect(issueDialog).toBeHidden();

    // 查出该令牌 id（校验队列页来源 app-tasks-<tokenId>）。
    const listRes = await page.request.get(`/api/v1/app-tasks/tokens?projectId=${projectId}`);
    expect(listRes.status()).toBe(200);
    const tokenId =
      ((await listRes.json()) as { tokens: Array<{ id: string; name: string }> }).tokens.find(
        (t) => t.name === "生产投递机器人",
      )?.id ?? "";
    expect(tokenId).not.toBe("");

    // 持明文令牌实弹打 POST /api/v1/app-tasks（带 FAKE_ASK 让假助手快收尾、不占并发槽）。
    const taskNeedle = `托管应用实弹投递-${stamp}`;
    const submit1 = await postAppTask(browser, origin, secret1, {
      text: `${taskNeedle} FAKE_ASK`,
      dedupeKey: `e2e-key-${stamp}`,
    });
    expect(submit1.status).toBe(201);
    expect(submit1.json).toMatchObject({
      deduplicated: false,
      task: { projectId, priority: "low" },
    });

    // 刷新工程详情：明文不再出现，行内已用次数变为 1/100 且展示最近使用时间。
    await page.reload();
    await expect(panel.getByTestId("app-tasks-revealed-secret")).toHaveCount(0);
    await expect(row1).toContainText("10 次/分 · 今日 1/100", { timeout: 15_000 });
    await expect(row1).toContainText("最近使用");
    await expect(row1).not.toContainText("尚未使用");

    // 跳转工程队列页：看到刚投递的任务及来源 app-tasks-<tokenId>（AT-18）。
    await page.goto(`/projects/${projectId}/queue`);
    const queueRow = page
      .getByRole("list", { name: /在途任务|最近收场/ })
      .locator("li")
      .filter({ hasText: taskNeedle });
    await expect(queueRow).toBeVisible({ timeout: 15_000 });
    await expect(queueRow).toContainText(`来自 app-tasks-${tokenId}`);

    // 返回工程详情页：编辑名称并清空限频（改为不限）。
    await page.goto(`/projects/${projectId}`);
    await expect(row1).toBeVisible({ timeout: 15_000 });
    await row1.getByRole("button", { name: "编辑", exact: true }).click();
    const editDialog = page.getByRole("dialog", { name: "编辑应用任务令牌" });
    await expect(editDialog).toBeVisible();
    await editDialog.getByLabel("名称", { exact: true }).fill("巡检告警通道");
    await editDialog.getByLabel("每分钟限频（次/分）").fill("");
    await editDialog.getByLabel("每日限额（条/日）").fill("");
    await editDialog.getByRole("button", { name: "保存", exact: true }).click();
    await expect(editDialog).toBeHidden({ timeout: 15_000 });

    const renamedRow = list.getByRole("listitem", { name: "应用任务令牌 巡检告警通道" });
    await expect(renamedRow).toBeVisible({ timeout: 15_000 });
    await expect(renamedRow).toContainText("不限 · 今日 1 次");

    // 两步确认轮换：旧密文立回 401，新密文可投递 201。
    await renamedRow.getByRole("button", { name: "轮换", exact: true }).click();
    await expect(renamedRow).toContainText("轮换令牌之前");
    await renamedRow.getByRole("button", { name: /^再点一次确认轮换/ }).click();
    await expect(secretEl).toBeVisible({ timeout: 15_000 });
    const secret2 = (await secretEl.innerText()).trim();
    expect(secret2).toMatch(/^nx_task_/);
    expect(secret2).not.toBe(secret1);
    expect(await storageContains(page, secret2)).toBe(false);

    const oldSubmit = await postAppTask(browser, origin, secret1, { text: "旧令牌不应成功" });
    expect(oldSubmit.status).toBe(401);
    const newSubmit = await postAppTask(browser, origin, secret2, {
      text: `轮换后实弹投递-${stamp} FAKE_ASK`,
    });
    expect(newSubmit.status).toBe(201);

    await panel.getByRole("button", { name: "我已保存，收起", exact: true }).click();
    await expect(secretEl).toHaveCount(0);

    // 两步确认吊销：行消失、回空态，新密文也立回 401。
    await renamedRow.getByRole("button", { name: "吊销", exact: true }).click();
    await expect(renamedRow).toContainText("吊销令牌之前");
    await renamedRow.getByRole("button", { name: /^再点一次确认吊销/ }).click();
    await expect(renamedRow).toHaveCount(0, { timeout: 15_000 });
    await expect(panel).toContainText("本工程尚未签发应用任务令牌");

    const revokedSubmit = await postAppTask(browser, origin, secret2, { text: "吊销后不应成功" });
    expect(revokedSubmit.status).toBe(401);
    clean();
  });

  test("500 模拟失败常显请求号、430px 窄屏无横向溢出、普通用户与非管理员创建者零请求", async ({
    page,
    browser,
  }) => {
    const clean = watchForMistakes(page);
    await signIn(page);

    const stamp = Date.now().toString(36);
    const projectId = await createProject(
      page.request,
      `e2e-at-guard-${stamp}`,
      "应用投递护栏工程",
    );

    // 模拟 500：面板常显带请求号的错误 Notice。
    await page.route(/\/api\/v1\/app-tasks\/tokens(\?.*)?$/, (route) =>
      route.fulfill({
        status: 500,
        json: {
          error: {
            code: "internal_error",
            message: "服务器内部错误",
            requestId: "req-e2e-at-500",
          },
        },
      }),
    );
    await page.goto(`/projects/${projectId}`);
    const panel = page.getByRole("region", { name: "应用任务投递令牌" });
    await expect(panel.getByText(/令牌清单拉取失败/)).toBeVisible({ timeout: 15_000 });
    await expect(panel.getByText("req-e2e-at-500")).toBeVisible();
    await page.unroute(/\/api\/v1\/app-tasks\/tokens(\?.*)?$/);

    // 430px 窄屏（含一次性明文卡、令牌行、展开的接入示例）无横向溢出（AT-18）。
    await page.reload();
    await expect(panel).toBeVisible({ timeout: 15_000 });
    await panel.getByRole("button", { name: "签发令牌" }).click();
    const dialog = page.getByRole("dialog", { name: "签发应用任务令牌" });
    await dialog.getByLabel("名称", { exact: true }).fill("窄屏走查超长名称自动化投递服务");
    await dialog.getByRole("button", { name: "签发令牌", exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });
    await expect(panel.getByTestId("app-tasks-revealed-secret")).toBeVisible({ timeout: 15_000 });
    await panel.getByText("接入示例", { exact: true }).click();

    await page.setViewportSize({ width: 430, height: 860 });
    // 等侧栏抽屉完成 200ms 过渡滑出窗口后再量内容区横向溢出（AGENTS.md 慢 runner 教训）。
    await expect
      .poll(async () => (await page.locator("aside").first().boundingBox())?.x ?? 0, {
        timeout: 10_000,
      })
      .toBeLessThanOrEqual(-240);
    await expectFitsHorizontally(page);
    await page.setViewportSize({ width: 1280, height: 800 });

    // 纯生产部署面（faceMode === "prod"）下防御性隐藏面板且零请求（AT-15、AT-18）。
    const prodCtx = await browser.newContext({ baseURL: new URL(page.url()).origin });
    try {
      const prodPage = await prodCtx.newPage();
      const cleanProd = watchForMistakes(prodPage);
      const prodAsked: string[] = [];
      prodPage.on("request", (req) => prodAsked.push(req.url()));
      await prodPage.route("**/api/v1/auth/oidc/status", (route) =>
        route.fulfill({
          status: 200,
          json: {
            enabled: false,
            providers: [],
            faceMode: "prod",
            localLoginEnabled: true,
          },
        }),
      );
      await signIn(prodPage);
      await prodPage.goto(`/projects/${projectId}`);
      await expect(
        prodPage.getByRole("heading", { level: 1, name: "应用投递护栏工程" }),
      ).toBeVisible({
        timeout: 15_000,
      });
      await expect(prodPage.getByRole("region", { name: "应用任务投递令牌" })).toHaveCount(0);
      // 冷刷新直接落到工程详情页也不应抢发 /api/v1/app-tasks/tokens 请求。
      await prodPage.reload();
      await expect(
        prodPage.getByRole("heading", { level: 1, name: "应用投递护栏工程" }),
      ).toBeVisible({
        timeout: 15_000,
      });
      await expect(prodPage.getByRole("region", { name: "应用任务投递令牌" })).toHaveCount(0);
      expect(prodAsked.filter((u) => u.includes("/api/v1/app-tasks"))).toEqual([]);
      cleanProd();
    } finally {
      await prodCtx.close();
    }

    // 建一个独立普通账号，赋其共享工程可见权并再自建工程（验证非管理员创建者也不渲染、零请求）。
    const memberName = `e2e_at_user_${stamp}`;
    const memberPassword = "member-password-1";
    const madeMember = await page.request.post("/api/v1/users", {
      data: { username: memberName, password: memberPassword },
    });
    expect(madeMember.status()).toBe(201);
    const memberId = ((await madeMember.json()) as { account: { id: string } }).account.id;
    const madeGroup = await page.request.post("/api/v1/groups", {
      data: { name: `应用投递走查组${stamp}`, memberIds: [memberId] },
    });
    expect(madeGroup.status()).toBe(201);
    const groupId = ((await madeGroup.json()) as { group: { id: string } }).group.id;
    const bound = await page.request.put(`/api/v1/groups/${groupId}/projects`, {
      data: { projectIds: [projectId] },
    });
    expect(bound.status()).toBe(200);

    const base = new URL(page.url()).origin;
    const userCtx = await browser.newContext({ baseURL: base });
    try {
      const userPage = await userCtx.newPage();
      const cleanUser = watchForMistakes(userPage);
      const asked: string[] = [];
      userPage.on("request", (req) => asked.push(req.url()));

      await signIn(userPage, { username: memberName, password: memberPassword });

      // 场景 A：普通组成员打开管理员的共享工程 -> 无面板、零请求。
      await userPage.goto(`/projects/${projectId}`);
      await expect(
        userPage.getByRole("heading", { level: 1, name: "应用投递护栏工程" }),
      ).toBeVisible({
        timeout: 15_000,
      });
      await expect(userPage.getByRole("region", { name: "应用任务投递令牌" })).toHaveCount(0);
      await expect(userPage.getByRole("button", { name: "签发令牌" })).toHaveCount(0);

      // 场景 B：普通用户作为工程创建者打开自己的工程 -> 看得到「危险动作」但仍无令牌面板、零请求。
      const ownProjectId = await createProject(
        userPage.request,
        `e2e-at-own-${stamp}`,
        "普通创建者工程",
      );
      await userPage.goto(`/projects/${ownProjectId}`);
      await expect(userPage.getByRole("heading", { level: 1, name: "普通创建者工程" })).toBeVisible(
        {
          timeout: 15_000,
        },
      );
      await expect(userPage.getByRole("region", { name: "删除工程" })).toBeVisible();
      await expect(userPage.getByRole("region", { name: "应用任务投递令牌" })).toHaveCount(0);
      await expect(userPage.getByRole("button", { name: "签发令牌" })).toHaveCount(0);

      expect(asked.filter((u) => u.includes("/api/v1/app-tasks"))).toEqual([]);

      // 后端闸口仍拦 403。
      const forced = await userPage.request.get(
        `/api/v1/app-tasks/tokens?projectId=${ownProjectId}`,
      );
      expect(forced.status()).toBe(403);
      cleanUser();
    } finally {
      await userCtx.close();
    }
    clean();
  });
});
