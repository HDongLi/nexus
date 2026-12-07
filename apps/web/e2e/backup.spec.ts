// Backup operations end-to-end walkthrough (2026-12-07 W2-P3-FE, spec BK-18, DM-50/51):
// Covers: /prod backup ops panel (schedule, stale/failed badges, binding + platform registry rows) ->
// trigger "立即备份全部" -> poll until settled -> verify retained snapshots & expanded BackupItem
// details -> switch to /data-map to verify auto-lit backup counts -> inject fake-backup failure ->
// verify persistent failure timestamp & human reason on both /prod and /data-map -> 409 conflict &
// 500 refresh preservation with requestId -> 430px narrow viewport fit -> non-admin zero requests.
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { ACCOUNTS } from "./accounts.ts";
import { dataDeclaration, locationBlockOf, openDataMap } from "./data-map-kit.ts";
import {
  SKIP_LINKS,
  canReleaseOnce,
  declaration,
  ensureBinding,
  ensureProject,
  ensureServer,
  pushFiles,
  setFakeScript,
  startRelease,
  waitSettled,
} from "./deploy-kit.ts";
import { expectFitsHorizontally, recordRequests } from "./servers-kit.ts";
import { signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

const stamp = Date.now().toString(36);
const dataDir = process.env.E2E_DATA_DIR ?? join(tmpdir(), "nexus-e2e");
const fakeBackupWorldFile = join(dataDir, "backup", "fake-backup.json");

interface FakeBackupScriptEntry {
  host?: string;
  script?: "backup" | "prune";
  declaredPath?: string;
  outcome: "ok" | "missing" | "permission" | "fail" | "unreachable";
  sizeBytes?: number;
}

async function setFakeBackupWorld(script: FakeBackupScriptEntry[] | null): Promise<void> {
  if (script === null) {
    await rm(fakeBackupWorldFile, { force: true }).catch(() => undefined);
    return;
  }
  await mkdir(dirname(fakeBackupWorldFile), { recursive: true });
  await writeFile(fakeBackupWorldFile, JSON.stringify({ script }), "utf8");
}

const backupPanel = (page: Page): Locator => page.getByRole("region", { name: "备份运维" });
const targetList = (page: Page): Locator =>
  backupPanel(page).getByRole("list", { name: "备份落点状态" });
const targetRowOf = (page: Page, needle: string): Locator =>
  targetList(page).locator("> li").filter({ hasText: needle });
const runList = (page: Page): Locator =>
  backupPanel(page).getByRole("list", { name: "最近备份运行历史" });
const triggerButton = (page: Page): Locator =>
  backupPanel(page).getByRole("button", { name: /立即备份全部|备份进行中…/ });

async function openProd(page: Page): Promise<void> {
  await page.goto("/prod");
  await expect(page.getByRole("heading", { level: 1, name: "生产管理台" })).toBeVisible({
    timeout: 15_000,
  });
  await expect(backupPanel(page)).toBeVisible({ timeout: 15_000 });
}

async function triggerAndWaitRun(page: Page): Promise<string> {
  const responsePromise = page.waitForResponse(
    (res) => res.url().includes("/api/v1/backups/run") && res.request().method() === "POST",
  );
  await backupPanel(page).getByRole("button", { name: "立即备份全部", exact: true }).click();
  const response = await responsePromise;
  expect(response.status()).toBe(202);
  const runId = ((await response.json()) as { run: { id: string } }).run.id;

  // 等按钮回到可点「立即备份全部」，且后端确认该运行已进入终态。
  await expect(
    backupPanel(page).getByRole("button", { name: "立即备份全部", exact: true }),
  ).toBeEnabled({ timeout: 25_000 });
  await expect
    .poll(
      async () => {
        const res = await page.request.get(`/api/v1/backups/runs/${runId}`);
        if (res.status() !== 200) return "loading";
        return ((await res.json()) as { run: { status: string } }).run.status;
      },
      { timeout: 25_000 },
    )
    .not.toBe("running");

  // 确保页面拿到最新状态与历史。
  await backupPanel(page).getByRole("button", { name: "刷新备份状态", exact: true }).click();
  return runId;
}

test.describe("备份运维面板（/prod）与数据地图联动（/data-map）（BK-18）", () => {
  test.afterAll(async () => {
    await setFakeBackupWorld(null);
  });

  test("触发备份、本机快照与逐项明细、数据地图亮灯、失败留痕、409/500 常显、430px 适配与非管理员零请求", async ({
    browser,
    page,
    baseURL,
  }) => {
    test.skip(!canReleaseOnce, SKIP_LINKS);
    test.setTimeout(150_000);

    const cleanAdmin = watchForMistakes(page);
    await signIn(page, ACCOUNTS.main);
    await setFakeScript(null);
    await setFakeBackupWorld(null);

    const retry = String(test.info().retry);
    const slug = `backup-e2e-${stamp}-${retry}`;
    const title = `备份验证工程 ${stamp}-${retry}`;
    const serverName = `备份假机 ${stamp}-${retry}`;
    const serverHost = `backup-${stamp}-${retry}.example.internal`;

    // 1. 部署带 nexus.data.json 的真实工程（1 个 SQLite 库 + 1 个目录）。
    const project = await ensureProject(page, slug, title);
    await pushFiles(
      project.id,
      {
        "nexus.deploy.json": declaration(),
        "nexus.data.json": dataDeclaration([
          { path: "data/app.db", kind: "file", note: "业务主库" },
          { path: "files/uploads", kind: "dir", note: "上传目录" },
        ]),
      },
      "部署与数据路径声明",
    );
    const serverId = await ensureServer(page, serverName, serverHost);
    const binding = await ensureBinding(page, project.id, serverId);
    await startRelease(page, binding.id);
    await waitSettled(page);

    // 2. 打开 /prod：核对顶部定时计划、计数徽标、已部署落点行与平台本机快照行。
    await openProd(page);
    const panel = backupPanel(page);
    await expect(panel).toContainText(/每日 \d{2}:\d{2} 自动备份|自动备份已关闭/);
    await expect(panel).toContainText(/陈旧落点 [1-9]\d*/);
    await expect(triggerButton(page)).toBeVisible();

    const bindingRow = targetRowOf(page, title);
    await expect(bindingRow).toBeVisible({ timeout: 15_000 });
    await expect(bindingRow).toContainText(serverName);
    await expect(bindingRow).toContainText("还没有备份");
    await expect(bindingRow).toContainText("0 份");

    const registryRow = targetRowOf(page, "平台本机快照（本机隔离）");
    await expect(registryRow).toBeVisible();

    // 3. 点击「立即备份全部」并等待收场：校验落点更新、本机快照更新与运行历史逐项明细。
    await triggerAndWaitRun(page);

    await expect(bindingRow).toContainText("2 份", { timeout: 15_000 });
    await expect(bindingRow).toContainText("正常");
    await expect(bindingRow).not.toContainText("还没有备份");
    await expect(registryRow).toContainText(/[1-9]\d* \/ 14 代/, { timeout: 15_000 });
    await expect(registryRow).toContainText("正常");

    const firstRun = runList(page).locator("> li").first();
    await expect(firstRun).toBeVisible({ timeout: 15_000 });
    await firstRun.getByRole("button").click();

    const firstItems = firstRun.getByRole("list", { name: "备份运行明细" });
    await expect(firstItems).toBeVisible({ timeout: 15_000 });
    const dbItem = firstItems
      .locator("> li")
      .filter({ hasText: title })
      .filter({ hasText: "data/app.db" });
    await expect(dbItem).toContainText("SQLite 数据库");
    await expect(dbItem).toContainText("成功");
    await expect(dbItem).toContainText("4.0 KB");
    const dirItem = firstItems
      .locator("> li")
      .filter({ hasText: title })
      .filter({ hasText: "files/uploads" });
    await expect(dirItem).toContainText("目录归档");
    await expect(dirItem).toContainText("成功");
    await expect(dirItem).toContainText("8.0 KB");
    const regItem = firstItems.locator("> li").filter({ hasText: "本机快照" });
    await expect(regItem).toContainText("registry");
    await expect(regItem).toContainText("成功");

    // 4. 切 /data-map：确认备份列自动亮灯为真实份数（DM-50/51）。
    await openDataMap(page);
    const dmBlock = locationBlockOf(page, title, serverName);
    await expect(dmBlock).toBeVisible({ timeout: 15_000 });
    await expect(dmBlock).toContainText("2 份 · 最新");
    await expect(dmBlock).not.toContainText("未接入备份");
    await expect(dmBlock).not.toContainText("还没有备份");

    // 5. 通过假备份服务器注入该主机权限失败 -> 再跑备份（本机快照仍成 -> 部分失败，旧 2 份保底不删）-> 两页同时常显失败时刻与人话原因（B-050）。
    await setFakeBackupWorld([{ host: serverHost, script: "backup", outcome: "permission" }]);
    await openProd(page);
    await triggerAndWaitRun(page);

    await expect(panel).toContainText(/失败落点 [1-9]\d*/, { timeout: 15_000 });
    const failedBindingRow = targetRowOf(page, title);
    await expect(failedBindingRow).toContainText("最近失败：", { timeout: 15_000 });
    await expect(failedBindingRow).toContainText("2 份");

    const partialRun = runList(page).locator("> li").first();
    await expect(partialRun).toContainText("部分失败", { timeout: 15_000 });
    await partialRun.getByRole("button").click();
    const failedItems = partialRun.getByRole("list", { name: "备份运行明细" });
    const failedDbItem = failedItems
      .locator("> li")
      .filter({ hasText: title })
      .filter({ hasText: "data/app.db" });
    await expect(failedDbItem).toContainText("失败", { timeout: 15_000 });
    await expect(failedDbItem).toContainText("目标路径权限不足，无法读取");
    await expect(failedDbItem).not.toContainText("/srv/");

    // 切 /data-map 确认失败行同步常显。
    await openDataMap(page);
    const failedDmBlock = locationBlockOf(page, title, serverName);
    await expect(failedDmBlock).toContainText("2 份 · 最新", { timeout: 15_000 });
    await expect(failedDmBlock).toContainText("最近一次备份失败：");

    await setFakeBackupWorld(null);

    // 6. 回 /prod 验证 409 冲突常显提示、刷新 500 保留已有视图且带 requestId。
    await openProd(page);
    const runEndpoint = /\/api\/v1\/backups\/run$/;
    await page.route(runEndpoint, (route) =>
      route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({
          error: {
            code: "backup_already_running",
            message: "已有一次备份运行正在进行，请等待当前运行完成",
            requestId: "req-backup-409",
            details: { runningRunId: "00000000-0000-4000-8000-000000000049" },
          },
        }),
      }),
    );
    await panel.getByRole("button", { name: "立即备份全部", exact: true }).click();
    await expect(panel.getByRole("alert").filter({ hasText: "已有一次备份在运行" })).toBeVisible({
      timeout: 15_000,
    });
    await page.unroute(runEndpoint);

    const statusEndpoint = /\/api\/v1\/backups\/status$/;
    await page.route(statusEndpoint, (route) =>
      route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({
          error: {
            code: "internal_error",
            message: "模拟备份状态接口故障",
            requestId: "req-backup-status-500",
          },
        }),
      }),
    );
    await panel.getByRole("button", { name: "刷新备份状态", exact: true }).click();
    await expect(panel.getByText("备份状态拉取失败")).toBeVisible({ timeout: 15_000 });
    await expect(panel.getByText("请求号 req-backup-status-500")).toBeVisible();
    await expect(targetRowOf(page, title)).toBeVisible();
    await expect(targetRowOf(page, "平台本机快照（本机隔离）")).toBeVisible();
    await page.unroute(statusEndpoint);
    await panel.getByRole("button", { name: "刷新备份状态", exact: true }).click();
    await expect(panel.getByText("备份状态拉取失败")).toHaveCount(0, { timeout: 15_000 });

    // 验证超 26 小时陈旧徽标与运行中禁点态（「超过一天没有备份」+「备份进行中…」）。
    const liveStatusRes = await page.request.get("/api/v1/backups/status");
    expect(liveStatusRes.status()).toBe(200);
    const liveStatus = (await liveStatusRes.json()) as {
      runningRunId: string | null;
      staleCount: number;
      bindings: Array<{ bindingId: string; stale: boolean }>;
    };
    const fakeActiveRunId = "00000000-0000-4000-8000-000000000055";
    await page.route(statusEndpoint, (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ...liveStatus,
          runningRunId: fakeActiveRunId,
          staleCount: Math.max(1, liveStatus.staleCount),
          bindings: liveStatus.bindings.map((b) =>
            b.bindingId === binding.id ? { ...b, stale: true } : b,
          ),
        }),
      }),
    );
    const fakeRunDetailEndpoint = new RegExp(`/api/v1/backups/runs/${fakeActiveRunId}$`);
    await page.route(fakeRunDetailEndpoint, (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          run: {
            id: fakeActiveRunId,
            trigger: "manual",
            scope: "all",
            status: "running",
            createdById: null,
            startedAt: new Date().toISOString(),
            finishedAt: "",
            succeededCount: 0,
            failedCount: 0,
            skippedCount: 0,
            totalBytes: 0,
            summary: "",
          },
          items: [],
        }),
      }),
    );
    await panel.getByRole("button", { name: "刷新备份状态", exact: true }).click();
    await expect(targetRowOf(page, title)).toContainText("超过一天没有备份", { timeout: 15_000 });
    await expect(panel.getByRole("button", { name: "备份进行中…", exact: true })).toBeDisabled();
    await expect(panel.getByText("备份进行中", { exact: true })).toBeVisible();
    await page.unroute(statusEndpoint);
    await page.unroute(fakeRunDetailEndpoint);
    await panel.getByRole("button", { name: "刷新备份状态", exact: true }).click();
    await expect(panel.getByRole("button", { name: "立即备份全部", exact: true })).toBeEnabled({
      timeout: 15_000,
    });

    // 7. 展开明细后验证 430px 窄屏折卡适配与零横向溢出。
    const latestRunForNarrow = runList(page).locator("> li").first();
    await latestRunForNarrow.getByRole("button").click();
    await expect(latestRunForNarrow.getByRole("list", { name: "备份运行明细" })).toBeVisible({
      timeout: 15_000,
    });
    await page.setViewportSize({ width: 430, height: 860 });
    await expect
      .poll(async () => (await page.locator("aside").first().boundingBox())?.x ?? 0, {
        timeout: 10_000,
      })
      .toBeLessThanOrEqual(-240);
    await expectFitsHorizontally(page);
    await page.setViewportSize({ width: 1280, height: 800 });

    // 8. 普通用户访问 /prod 被 AdminRequired 拦下且发出零条 /api/v1/backups 请求。
    const userCtx = await browser.newContext(baseURL === undefined ? {} : { baseURL });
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
      expect(sent.slice(before).filter((req) => req.url.includes("/api/v1/backups"))).toEqual([]);
      cleanUser();
    } finally {
      await userCtx.close();
    }

    cleanAdmin();
  });
});
