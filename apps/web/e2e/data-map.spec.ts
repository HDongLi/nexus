// Data map page end-to-end walkthrough (2026-12-06, T-0098, design 13「端到端」, spec DM-60..DM-64).
// Nine steps in one serial group against the real backend + in-repo fake server + fake data server:
// 1. Deploy project with nexus.data.json (2 paths) -> authority + 2 path rows + size + ago + 还没有备份（2026-12-07 P3 接通 BackupSource 后由「未接入备份」切为「还没有备份」）
// 2. Push 3rd path & redeploy -> 15s 内多出第三行 (发成即量)
// 3. Fake data server marks one path unreadable + 重新量 -> 「量不到」(不是「不存在」)
// 4. Fake data server unreachable + 重新量 -> 常显原因加「以下是…量到的」、原路径还在；恢复后警示消失
// 5. Fake data server reports 300 MB undeclared dir in release top -> 警示展开看目录名与「下一次发布不会带过去」
// 6. Bind second server & deploy -> authority switches; disable second -> authority falls back + 「已停用」; remove -> gone
// 7. Visibility: colleague seeing project but not server sees「在你看不见的一台服务器上」; e2e_other sees nothing
// 8. 500 on read -> 「拉取失败」常显、原卡还在
// 9. Narrow viewport (< 768px) fits horizontally
import { expect, test } from "@playwright/test";
import { ACCOUNTS } from "./accounts.ts";
import {
  dataDeclaration,
  dataMapNav,
  ensureProjectOnlyColleague,
  locationBlockOf,
  openDataMap,
  projectCard,
  remeasureButton,
  setFakeDataWorld,
} from "./data-map-kit.ts";
import {
  canReleaseAgain,
  canReleaseOnce,
  declaration,
  ensureBinding,
  ensureProject,
  ensureServer,
  pushFiles,
  SKIP_LINKS,
  SKIP_REPLACE,
  startRelease,
  waitRelease,
} from "./deploy-kit.ts";
import { expectFitsHorizontally } from "./servers-kit.ts";
import { signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

const stamp = Date.now().toString(36);

test.describe.serial("数据地图走查（DM-60..DM-64）", () => {
  const slug = `e2e-dm-${stamp}`;
  const title = `数据地图演示 ${stamp}`;
  const hostA = `dm-a-${stamp}.example.invalid`;
  const hostB = `dm-b-${stamp}.example.invalid`;
  const serverA = `地图甲 ${stamp}`;
  const serverB = `地图乙 ${stamp}`;

  let projectId = "";
  let serverAId = "";
  let serverBId = "";
  let bindingAId = "";
  let bindingBId = "";

  test.afterAll(async () => {
    await setFakeDataWorld(null);
  });

  test("1. 发布带数据声明的工程后，地图显示权威库、两条路径与还没有备份", async ({ page }) => {
    test.skip(!canReleaseOnce, SKIP_LINKS);
    test.setTimeout(120_000);
    const clean = watchForMistakes(page);
    await signIn(page, ACCOUNTS.main);

    const project = await ensureProject(page, slug, title);
    projectId = project.id;
    await pushFiles(
      projectId,
      {
        "nexus.deploy.json": declaration(),
        "nexus.data.json": dataDeclaration([
          { path: "data/app.db", kind: "file", note: "主库" },
          { path: "files/pdfs", kind: "dir", note: "上传文件" },
        ]),
      },
      "初版部署与数据声明",
    );

    serverAId = await ensureServer(page, serverA, hostA);
    const bindingA = await ensureBinding(page, projectId, serverAId);
    bindingAId = bindingA.id;

    await setFakeDataWorld({
      hosts: {
        [hostA]: {
          [projectId]: {
            paths: {
              "data/app.db": {
                state: "present",
                size: 1024 * 64,
                sidecars: { wal: { size: 2048 } },
              },
              "files/pdfs": { state: "present", isDir: true },
            },
          },
        },
      },
    });

    const release = await startRelease(page, bindingAId);
    await waitRelease(page, release.id, "succeeded");

    await openDataMap(page);
    await expect(dataMapNav(page)).toBeVisible();
    const card = projectCard(page, title);
    await expect(card).toBeVisible({ timeout: 20_000 });
    await expect(card).toContainText(`权威库：${serverA}`);

    const block = locationBlockOf(page, title, serverA);
    await expect(block).toContainText("权威库");
    await expect(block).toContainText("data/app.db", { timeout: 20_000 });
    await expect(block).toContainText("64 KB");
    await expect(block).toContainText("预写日志 2.0 KB");
    await expect(block).toContainText("files/pdfs");
    await expect(block).toContainText("前");
    // 2026-12-07 W2-P3-FE：P3 后端已将 BackupSource 接进 compose.ts，未备份落点按 DM-50/BK-14 展示「还没有备份」。
    await expect(block).toContainText("还没有备份");
    await expect(page.getByText("这里说的备份只是工程的数据")).toBeVisible();
    clean();
  });

  test("2. 提交第三条路径并再发，15 秒内多出那一行（发成即量）", async ({ page }) => {
    test.skip(!canReleaseAgain, SKIP_REPLACE);
    test.setTimeout(120_000);
    const clean = watchForMistakes(page);
    await signIn(page, ACCOUNTS.main);
    await openDataMap(page);

    await pushFiles(
      projectId,
      {
        "nexus.deploy.json": declaration(),
        "nexus.data.json": dataDeclaration([
          { path: "data/app.db", kind: "file", note: "主库" },
          { path: "files/pdfs", kind: "dir", note: "上传文件" },
          { path: "data/extra.db", kind: "file", note: "扩展库" },
        ]),
      },
      "增加第三条数据路径",
    );
    const release = await startRelease(page, bindingAId);
    await waitRelease(page, release.id, "succeeded");

    const block = locationBlockOf(page, title, serverA);
    await expect(block).toContainText("data/extra.db", { timeout: 20_000 });
    clean();
  });

  test("3. 路径回「量不到」与整台「连不上」后再恢复", async ({ page }) => {
    test.skip(!canReleaseOnce, SKIP_LINKS);
    test.setTimeout(90_000);
    const clean = watchForMistakes(page);
    await signIn(page, ACCOUNTS.main);
    await openDataMap(page);

    // 一条路径权限不够 -> 「量不到」，不是「不在」
    await setFakeDataWorld({
      hosts: {
        [hostA]: {
          [projectId]: {
            paths: {
              "data/app.db": { state: "present", size: 4096 },
              "files/pdfs": { state: "unreadable", reason: "permission" },
            },
          },
        },
      },
    });
    await remeasureButton(page).click();
    const block = locationBlockOf(page, title, serverA);
    await expect(block).toContainText("量不到", { timeout: 25_000 });

    // 整台连不上 -> 常显原因加「以下是 … 量到的」，原路径仍在
    await setFakeDataWorld({
      script: [{ host: hostA, script: "measure", outcome: "unreachable" }],
    });
    await remeasureButton(page).click();
    await expect(block).toContainText("连不上这台服务器", { timeout: 25_000 });
    await expect(block).toContainText("量到的");
    await expect(block).toContainText("data/app.db");

    // 恢复正常 -> 警示消失
    await setFakeDataWorld(null);
    await remeasureButton(page).click();
    await expect(block).not.toContainText("连不上这台服务器", { timeout: 25_000 });
    clean();
  });

  test("4. 发布目录顶层出现 300 MB 未声明目录，点开看目录名与后果", async ({ page }) => {
    test.skip(!canReleaseAgain, SKIP_REPLACE);
    test.setTimeout(120_000);
    const clean = watchForMistakes(page);
    await signIn(page, ACCOUNTS.main);

    await setFakeDataWorld({
      hosts: {
        [hostA]: {
          [projectId]: {
            top: [{ name: "models", sizeBytes: 300 * 1024 * 1024 }],
          },
        },
      },
    });
    await pushFiles(
      projectId,
      {
        "nexus.deploy.json": declaration(),
        "nexus.data.json": dataDeclaration([
          { path: "data/app.db", kind: "file", note: "主库" },
          { path: "files/pdfs", kind: "dir", note: "上传文件" },
        ]),
        "trigger-audit.txt": stamp,
      },
      "触发审计检查",
    );
    const release = await startRelease(page, bindingAId);
    await waitRelease(page, release.id, "succeeded");

    await openDataMap(page);
    const block = locationBlockOf(page, title, serverA);
    const toggle = block.getByRole("button", { name: /有 1 个不在代码里的大目录/ });
    await expect(toggle).toBeVisible({ timeout: 20_000 });
    await toggle.click();
    await expect(block).toContainText("models");
    await expect(block).toContainText("下一次发布不会带过去");
    clean();
  });

  test("5. 再绑第二台、发成切换权威库，停用换回第一台并标已停用，移除后只剩第一台", async ({
    page,
  }) => {
    test.skip(!canReleaseOnce, SKIP_LINKS);
    test.setTimeout(120_000);
    const clean = watchForMistakes(page);
    await signIn(page, ACCOUNTS.main);
    await setFakeDataWorld(null);

    serverBId = await ensureServer(page, serverB, hostB);
    const bindingB = await ensureBinding(page, projectId, serverBId);
    bindingBId = bindingB.id;
    const release = await startRelease(page, bindingBId);
    await waitRelease(page, release.id, "succeeded");

    await openDataMap(page);
    const card = projectCard(page, title);
    await expect(card).toContainText(`权威库：${serverB}`, { timeout: 20_000 });
    await expect(locationBlockOf(page, title, serverB)).toContainText("权威库");

    // 停用第二台绑定 -> 权威库回到第一台，第二台仍显示且标「已停用」
    const disabled = await page.request.post(`/api/v1/bindings/${bindingBId}/disable`);
    expect(disabled.status()).toBe(200);
    await page.reload();
    await expect(projectCard(page, title)).toContainText(`权威库：${serverA}`, {
      timeout: 20_000,
    });
    await expect(locationBlockOf(page, title, serverB)).toContainText("已停用");

    // 移除第二台绑定 -> 只剩第一台
    const removed = await page.request.delete(`/api/v1/bindings/${bindingBId}`);
    expect(removed.status()).toBe(200);
    await page.reload();
    await expect(locationBlockOf(page, title, serverB)).toHaveCount(0);
    await expect(locationBlockOf(page, title, serverA)).toBeVisible();
    clean();
  });

  test("6. 可见性隔离、500 拉取失败不清空原卡、窄屏不横向溢出", async ({
    browser,
    page,
    baseURL,
  }) => {
    test.skip(!canReleaseOnce, SKIP_LINKS);
    const clean = watchForMistakes(page);
    await signIn(page, ACCOUNTS.main);

    // 建一个看得见工程、看不见服务器的普通同事
    const viewer = `dm_viewer_${stamp}`;
    const viewerPw = "viewer-pass-1";
    await ensureProjectOnlyColleague(
      page,
      viewer,
      viewerPw,
      `dm-grp-${stamp}`,
      projectId,
      serverAId,
    );

    const ctxOptions = baseURL === undefined ? {} : { baseURL };
    const ctx1 = await browser.newContext(ctxOptions);
    const p1 = await ctx1.newPage();
    const clean1 = watchForMistakes(p1);
    await signIn(p1, { username: viewer, password: viewerPw });
    await openDataMap(p1);
    const card1 = projectCard(p1, title);
    await expect(card1).toBeVisible();
    await expect(card1).toContainText("权威库：在你看不见的一台服务器上");
    await expect(card1).not.toContainText(serverA);
    clean1();
    await ctx1.close();

    // e2e_other 看不见这个工程
    const ctx2 = await browser.newContext(ctxOptions);
    const p2 = await ctx2.newPage();
    const clean2 = watchForMistakes(p2);
    await signIn(p2, ACCOUNTS.other);
    await openDataMap(p2);
    await expect(projectCard(p2, title)).toHaveCount(0);
    clean2();
    await ctx2.close();

    // 管理员打开后拦一次 500：出现「拉取失败」，原来的卡还在
    await openDataMap(page);
    await expect(projectCard(page, title)).toBeVisible();
    let intercepted = false;
    await page.route("**/api/v1/data-map", async (route) => {
      if (!intercepted && route.request().method() === "GET") {
        intercepted = true;
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({
            error: { code: "internal_error", message: "模拟故障", requestId: "req-dm-500" },
          }),
        });
        return;
      }
      await route.continue();
    });
    // 触发一次立即重取（重新聚焦触发 TanStack Query refetchOnWindowFocus 或等下一拍）
    await expect(page.getByText("拉取失败")).toBeVisible({ timeout: 25_000 });
    await expect(projectCard(page, title)).toBeVisible();

    // 窄窗口 (< 768px) 可用且无横向溢出（先等侧栏抽屉滑出窗口左边再量，避免慢 runner 上量在半路）
    await page.setViewportSize({ width: 430, height: 840 });
    await expect
      .poll(async () => (await page.locator("aside").first().boundingBox())?.x ?? 0, {
        timeout: 10_000,
      })
      .toBeLessThanOrEqual(-240);
    await expectFitsHorizontally(page);
    clean();
  });
});
