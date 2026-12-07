// Track P6 DR & Uptime optional panels end-to-end walkthrough (spec DR-19; design P6 §5.1, 2026-12-07 W5-P6-FE):
// Suite 1 (default server without extension env): verifies /prod hides both optional panels with zero
// /api/v1/dr/* and /api/v1/extensions/uptime/* requests and zero 404s, plus non-admin AdminRequired gate.
// Suite 2 (isolated fake COS + fake Kuma + API + Vite via dr-extension-kit.ts): full end-to-end loop:
// deploy & backup -> 409 dr_no_artifacts before backup -> two-step ConfirmButton push -> 3s polled
// <progress> bar (zero inline style=) -> settled history & DrItem expansion (zero registry uploads) ->
// 500 error preservation with requestId -> Uptime-Kuma healthy + disconnect degraded cache ->
// dark theme + 430px narrow viewport zero horizontal overflow + non-admin zero requests.
import { expect, test, type Locator, type Page } from "@playwright/test";
import { ACCOUNTS } from "./accounts.ts";
import { dataDeclaration } from "./data-map-kit.ts";
import {
  SKIP_LINKS,
  canReleaseOnce,
  declaration,
  ensureBinding,
  ensureProject,
  ensureServer,
  startRelease,
  waitRelease,
} from "./deploy-kit.ts";
import {
  E2E_DR_CONFIG,
  pushFilesToIsolatedRepo,
  startIsolatedDrStage,
  type IsolatedDrStage,
} from "./dr-extension-kit.ts";
import { expectFitsHorizontally, recordRequests } from "./servers-kit.ts";
import { signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

const stamp = Date.now().toString(36);
const backupPanel = (page: Page): Locator => page.getByRole("region", { name: "备份运维" });
const drPanel = (page: Page): Locator => page.getByRole("region", { name: "异地容灾" });
const uptimePanel = (page: Page): Locator => page.getByRole("region", { name: "存活监控" });
const drRunsList = (page: Page): Locator =>
  drPanel(page).getByRole("list", { name: "最近异地容灾推送历史" });

async function openProd(page: Page): Promise<void> {
  await page.goto("/prod");
  await expect(page.getByRole("heading", { level: 1, name: "生产管理台" })).toBeVisible({
    timeout: 15_000,
  });
  await expect(backupPanel(page)).toBeVisible({ timeout: 15_000 });
}

test.describe("定制扩展面板未配置时优雅隐藏（DR-07、DR-19）", () => {
  test("默认无扩展配置打开 /prod 隐藏两卡、零 /dr/ 与 /uptime/ 请求、零 404，且非管理员零扩展请求", async ({
    browser,
    page,
    baseURL,
  }) => {
    const cleanAdmin = watchForMistakes(page);
    await signIn(page, ACCOUNTS.main);

    const sent = recordRequests(page);
    const notFoundUrls: string[] = [];
    page.on("response", (res) => {
      if (res.status() === 404 && res.url().includes("/api/v1/")) {
        notFoundUrls.push(res.url());
      }
    });

    const capPromise = page.waitForResponse((res) =>
      res.url().includes("/api/v1/extensions/capabilities"),
    );
    await openProd(page);
    const capRes = await capPromise;
    expect(capRes.status()).toBe(200);
    expect(await capRes.json()).toEqual({
      dr: { enabled: false, provider: null },
      uptime: { enabled: false, provider: null },
    });

    await expect(drPanel(page)).toHaveCount(0);
    await expect(uptimePanel(page)).toHaveCount(0);

    // 点击顶部全页刷新按钮后依然不渲染两卡且不发出任何扩展子路由请求。
    await page.getByRole("button", { name: "刷新", exact: true }).click();
    await expect(backupPanel(page)).toBeVisible();
    await expect(drPanel(page)).toHaveCount(0);
    await expect(uptimePanel(page)).toHaveCount(0);

    const forbiddenRequests = sent.filter(
      (req) => req.url.includes("/api/v1/dr/") || req.url.includes("/api/v1/extensions/uptime/"),
    );
    expect(forbiddenRequests).toEqual([]);
    expect(notFoundUrls).toEqual([]);

    const userCtx = await browser.newContext(baseURL === undefined ? {} : { baseURL });
    try {
      const userPage = await userCtx.newPage();
      const cleanUser = watchForMistakes(userPage);
      const userSent = recordRequests(userPage);
      await signIn(userPage, ACCOUNTS.other);
      const before = userSent.length;
      await userPage.goto("/prod");
      await expect(userPage.getByText("需要管理员", { exact: true })).toBeVisible({
        timeout: 15_000,
      });
      expect(
        userSent
          .slice(before)
          .filter(
            (req) => req.url.includes("/api/v1/extensions/") || req.url.includes("/api/v1/dr/"),
          ),
      ).toEqual([]);
      cleanUser();
    } finally {
      await userCtx.close();
    }

    cleanAdmin();
  });
});

test.describe("定制扩展全开实弹闭环：异地容灾推云与存活监控降级（DR-19）", () => {
  test.describe.configure({ mode: "serial" });
  let stage: IsolatedDrStage | undefined;

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    if (!canReleaseOnce) return;
    stage = await startIsolatedDrStage();
  });

  test.afterAll(async () => {
    const active = stage;
    stage = undefined;
    if (active !== undefined) await active.close();
  });

  test("备份 -> 两步确认推云 -> 进度推进与历史展开 -> Kuma 正常与断连降级 -> 430px 与深色主题", async ({
    browser,
  }) => {
    test.skip(!canReleaseOnce, SKIP_LINKS);
    test.setTimeout(180_000);
    if (stage === undefined) throw new Error("独立扩展测试环境未启动");
    const env = stage;

    const adminCtx = await browser.newContext({ baseURL: env.webUrl });
    try {
      const page = await adminCtx.newPage();
      const cleanAdmin = watchForMistakes(page);
      await signIn(page, ACCOUNTS.main);

      const retry = String(test.info().retry);
      const slug = `dr-e2e-${stamp}-${retry}`;
      const title = `容灾验证工程 ${stamp}-${retry}`;
      const serverName = `容灾假机 ${stamp}-${retry}`;
      const serverHost = `dr-${stamp}-${retry}.example.internal`;

      // 1. 在独立隔离实例里部署带 nexus.data.json 的工程（1 个 SQLite 库 + 1 个目录）。
      const project = await ensureProject(page, slug, title);
      await pushFilesToIsolatedRepo(env.projectsRoot, project.id, {
        "nexus.deploy.json": declaration(),
        "nexus.data.json": dataDeclaration([
          { path: "data/app.db", kind: "file", note: "业务主库" },
          { path: "files/uploads", kind: "dir", note: "上传目录" },
        ]),
      });
      const serverId = await ensureServer(page, serverName, serverHost);
      const binding = await ensureBinding(page, project.id, serverId);
      const release = await startRelease(page, binding.id);
      await waitRelease(page, release.id, "succeeded");

      // 2. 打开 /prod：确认两张可选面板均已按能力发现挂载。
      await openProd(page);
      const dr = drPanel(page);
      const uptime = uptimePanel(page);
      await expect(dr).toBeVisible({ timeout: 15_000 });
      await expect(uptime).toBeVisible({ timeout: 15_000 });

      await expect(dr).toContainText(
        `${E2E_DR_CONFIG.bucket} · ${E2E_DR_CONFIG.region} · ${E2E_DR_CONFIG.prefix}`,
      );
      await expect(dr).toContainText("尚未推送");
      await expect(dr).not.toContainText(E2E_DR_CONFIG.secretId);
      await expect(dr).not.toContainText(E2E_DR_CONFIG.secretKey);

      // 2.1 无本地备份时两步确认推云应常显 409 dr_no_artifacts 人话提示。
      await dr.getByRole("button", { name: "手动推云", exact: true }).click();
      await dr.getByRole("button", { name: /再点一次确认推云/ }).click();
      await expect(
        dr.getByRole("alert").filter({ hasText: "当前没有可推送的工程备份" }),
      ).toBeVisible({ timeout: 15_000 });

      // 2.2 核对 Uptime-Kuma 初始正常状态卡与汇总计数。
      await expect(uptime).toContainText("正常 1", { timeout: 15_000 });
      await expect(uptime).toContainText("异常 1");
      await expect(uptime).toContainText("待定/维护 1");
      const monitors = uptime.getByRole("list", { name: "存活监控项列表" });
      await expect(monitors).toContainText("生产门户");
      await expect(monitors).toContainText("99.98%");
      await expect(monitors).toContainText("14 ms");
      await expect(monitors).toContainText("认证网关");
      await expect(monitors).toContainText("87.50%");
      await expect(monitors).toContainText("数据同步");

      // 3. 在上方「备份运维」触发一次真实本地备份并等待收场 -> 容灾卡自动亮出「有 2 份新备份待推送」。
      const backupPost = page.waitForResponse(
        (res) => res.url().includes("/api/v1/backups/run") && res.request().method() === "POST",
      );
      await backupPanel(page).getByRole("button", { name: "立即备份全部", exact: true }).click();
      const backupRes = await backupPost;
      expect(backupRes.status()).toBe(202);
      const backupRunId = ((await backupRes.json()) as { run: { id: string } }).run.id;
      await expect
        .poll(
          async () => {
            const res = await page.request.get(`/api/v1/backups/runs/${backupRunId}`);
            return res.status() === 200
              ? ((await res.json()) as { run: { status: string } }).run.status
              : "loading";
          },
          { timeout: 30_000 },
        )
        .not.toBe("running");

      await expect(dr).toContainText("有 2 份新备份待推送", { timeout: 15_000 });

      // 4. 在假 COS 第 2 份产物 PUT 上设同步拦截门，验证两步确认推云 + 3 秒轮询实时进度 + 零行内 style=。
      const hold = env.cos.holdArtifactPut(2);
      try {
        await dr.getByRole("button", { name: "手动推云", exact: true }).click();
        const confirmBtn = dr.getByRole("button", { name: /再点一次确认推云/ });
        await expect(confirmBtn).toBeVisible();
        const drPostPromise = page.waitForResponse(
          (res) => res.url().includes("/api/v1/dr/runs") && res.request().method() === "POST",
        );
        await confirmBtn.click();
        const drPostRes = await drPostPromise;
        expect(drPostRes.status()).toBe(202);

        await hold.reached;
        await expect(dr.getByRole("button", { name: "推送进行中…", exact: true })).toBeDisabled();
        const progressBar = dr.getByRole("progressbar", { name: "异地容灾推送进度" });
        await expect(progressBar).toBeVisible({ timeout: 15_000 });
        await expect(progressBar).not.toHaveAttribute("style");
        await expect(dr).toContainText("已完成 1 / 2 项（50%）", { timeout: 15_000 });
        await expect(progressBar).toHaveAttribute("value", "1");
        await expect(progressBar).toHaveAttribute("max", "2");
        await expect(dr).toContainText("dir · files/uploads");

        // 在途期间并发再推验证后端返回真实 409 dr_already_running。
        const dupRes = await page.request.post("/api/v1/dr/runs", { data: {} });
        expect(dupRes.status()).toBe(409);
        expect(((await dupRes.json()) as { error: { code: string } }).error.code).toBe(
          "dr_already_running",
        );
      } finally {
        hold.release();
      }

      // 放行第 2 份上传后，等待 3 秒轮询自然收场。
      const progressBar = dr.getByRole("progressbar", { name: "异地容灾推送进度" });
      await expect(dr.getByRole("button", { name: "手动推云", exact: true })).toBeEnabled({
        timeout: 20_000,
      });
      await expect(progressBar).toHaveCount(0, { timeout: 15_000 });
      await expect(dr).toContainText("已同步 ·", { timeout: 15_000 });
      await expect(dr).not.toContainText("有 2 份新备份待推送");

      // 核对假 COS 收到 2 份工程产物 + manifest + latest.json，绝无 registry 快照（DR-05）。
      const uploadedKeys = [...env.cos.objects.keys()];
      expect(uploadedKeys.some((k) => k.endsWith("/latest.json"))).toBe(true);
      expect(uploadedKeys.filter((k) => k.includes("/artifacts/")).length).toBe(2);
      expect(uploadedKeys.some((k) => k.includes("registry"))).toBe(false);

      // 5. 展开历史运行核对逐项 DrItem 明细（工程名、服务器名、路径、类型、体积、状态）。
      const firstRun = drRunsList(page).locator("> li").first();
      await expect(firstRun).toContainText("成功", { timeout: 15_000 });
      await firstRun.getByRole("button").click();
      const detailList = firstRun.getByRole("list", { name: "异地容灾推送明细" });
      await expect(detailList).toBeVisible({ timeout: 15_000 });
      const dbRow = detailList
        .locator("> li")
        .filter({ hasText: title })
        .filter({ hasText: "data/app.db" });
      await expect(dbRow).toContainText(serverName);
      await expect(dbRow).toContainText("SQLite 数据库");
      await expect(dbRow).toContainText("成功");
      await expect(dbRow).toContainText("4.0 KB");
      const dirRow = detailList
        .locator("> li")
        .filter({ hasText: title })
        .filter({ hasText: "files/uploads" });
      await expect(dirRow).toContainText("目录归档");
      await expect(dirRow).toContainText("成功");
      await expect(dirRow).toContainText("8.0 KB");
      await expect(detailList).not.toContainText("registry");

      // 6. 验证 DR 状态刷新 500 保留上次好快照并常显带 requestId 的 Notice。
      const drStatusRoute = /\/api\/v1\/dr\/status$/;
      await page.route(drStatusRoute, (route) =>
        route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({
            error: {
              code: "internal_error",
              message: "模拟容灾状态故障",
              requestId: "req-dr-status-500",
            },
          }),
        }),
      );
      await dr.getByRole("button", { name: "刷新异地容灾状态", exact: true }).click();
      await expect(dr.getByText("异地容灾状态拉取失败")).toBeVisible({ timeout: 15_000 });
      await expect(dr.getByText("请求号 req-dr-status-500")).toBeVisible();
      await expect(dr).toContainText("已同步 ·");
      await page.unroute(drStatusRoute);
      await dr.getByRole("button", { name: "刷新异地容灾状态", exact: true }).click();
      await expect(dr.getByText("异地容灾状态拉取失败")).toHaveCount(0, { timeout: 15_000 });

      // 7. 断开假 Kuma 上游并点击面板手动刷新（?refresh=true）-> 降级为 degraded 缓存态且不泄露内网地址。
      await env.kuma.close();
      const uptimeRefresh = page.waitForResponse((res) =>
        res.url().includes("/api/v1/extensions/uptime/status?refresh=true"),
      );
      await uptime.getByRole("button", { name: "刷新存活监控", exact: true }).click();
      const refreshRes = await uptimeRefresh;
      expect(refreshRes.status()).toBe(200);
      await expect(uptime).toContainText("监控服务暂不可达，当前展示缓存结果", { timeout: 15_000 });
      await expect(uptime).toContainText("缓存降级");
      await expect(monitors).toContainText("生产门户");
      await expect(monitors).toContainText("认证网关");
      await expect(uptime).not.toContainText("127.0.0.1");

      // 8. 切深色主题（.dark）+ 430px 窄屏验证零横向溢出与面板内零行内 style=。
      await expect(dr.locator("[style]")).toHaveCount(0);
      await expect(uptime.locator("[style]")).toHaveCount(0);
      await page.getByRole("button", { name: /主题：/ }).click();
      await page.getByRole("menuitemradio", { name: "深色" }).click();
      await expect(page.locator("html")).toHaveClass(/\bdark\b/);

      await page.setViewportSize({ width: 430, height: 860 });
      await expect
        .poll(async () => (await page.locator("aside").first().boundingBox())?.x ?? 0, {
          timeout: 10_000,
        })
        .toBeLessThanOrEqual(-240);
      await expectFitsHorizontally(page);
      await page.setViewportSize({ width: 1280, height: 800 });

      cleanAdmin();
    } finally {
      await adminCtx.close();
    }

    // 9. 普通用户访问已启用扩展的 /prod：被 AdminRequired 拦下且零扩展请求。
    const userCtx = await browser.newContext({ baseURL: env.webUrl });
    try {
      const userPage = await userCtx.newPage();
      const cleanUser = watchForMistakes(userPage);
      const sent = recordRequests(userPage);
      await signIn(userPage, ACCOUNTS.other);
      const before = sent.length;
      await userPage.goto("/prod");
      await expect(userPage.getByText("需要管理员", { exact: true })).toBeVisible({
        timeout: 15_000,
      });
      expect(
        sent
          .slice(before)
          .filter(
            (req) => req.url.includes("/api/v1/extensions/") || req.url.includes("/api/v1/dr/"),
          ),
      ).toEqual([]);
      cleanUser();
    } finally {
      await userCtx.close();
    }
  });
});
