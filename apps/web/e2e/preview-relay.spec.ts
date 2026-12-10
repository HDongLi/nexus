// Server-side dev preview relay end-to-end walkthrough (Phase 2A D2-FE, spec PR-19..PR-20, 2026-12-07;
// updated 2026-12-10 T-0114 for `/dev?channel=build` workstation channel).
import { expect, test } from "@playwright/test";
import { ACCOUNTS } from "./accounts.ts";
import { GitWork } from "./git-access-kit.ts";
import {
  commitFiles,
  logDialog,
  previewDeclarationJson,
  previewPanel,
  previewServerScript,
} from "./preview-relay-kit.ts";
import { expectFitsHorizontally, recordRequests } from "./servers-kit.ts";
import { fillLoginForm, signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

const stamp = Date.now().toString(36);

test.describe("服务端开发预览中继（D2-FE，PR-19..PR-20）", () => {
  test("无声明报错 → 推码启动 → 同源页面与 WS 互通 → 核对落后 → 更新重启 → 日志抽屉 → 详情页深色 430px 适配与两步停止", async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    const clean = watchForMistakes(page);

    const retry = String(test.info().retry);
    const slug = `e2e-prv-${stamp}-${retry}`;
    const displayName = `预览联调 ${stamp}-${retry}`;

    await signIn(page, ACCOUNTS.main);
    const origin = new URL(page.url()).origin;

    const made = await page.request.post("/api/v1/projects", {
      data: { slug, displayName, avatar: "" },
    });
    expect(made.status()).toBe(201);
    const projectId = ((await made.json()) as { project: { id: string } }).project.id;

    let tokenId = "";
    let sandboxId = "";
    let work: GitWork | null = null;

    try {
      // 准备一个活跃沙盒，验证「预览目标」下拉框能同步列出默认分支与在役沙盒（PR-20）。
      const sbRes = await page.request.post(`/api/v1/projects/${projectId}/sandboxes`, {
        data: { task: `prv-sb-${retry}` },
      });
      expect([200, 201]).toContain(sbRes.status());
      sandboxId = ((await sbRes.json()) as { sandbox: { id: string } }).sandbox.id;

      // 1. 尚无 nexus.preview.json 时在通道二（channel=build）点击启动：422 缺少预览声明在卡内常显。
      await page.goto(`/dev?project=${projectId}&channel=build`);
      const panel = previewPanel(page);
      await expect(panel).toBeVisible({ timeout: 15_000 });
      await expect(panel).toContainText("已停止", { timeout: 15_000 });
      await expect(panel.getByLabel("预览目标")).toContainText(`prv-sb-${retry}`, {
        timeout: 15_000,
      });
      await expect(panel.getByRole("button", { name: "打开预览" })).toBeDisabled();

      await panel.getByRole("button", { name: "启动", exact: true }).click();
      const missingAlert = panel.getByRole("alert");
      await expect(missingAlert).toContainText("缺少预览声明", { timeout: 15_000 });
      await expect(missingAlert).toContainText("请求号");

      // 2. 通过平台 /git/<slug>.git 推入含 nexus.preview.json 与极简 Node HTTP/WS 脚本的提交 v1。
      const tokenRes = await page.request.post("/api/v1/access-tokens", {
        data: { name: `e2e-preview-git-${stamp}-${retry}` },
      });
      expect(tokenRes.status()).toBe(201);
      const tokenPayload = (await tokenRes.json()) as {
        accessToken: { id: string };
        secret: string;
      };
      tokenId = tokenPayload.accessToken.id;
      const secret = tokenPayload.secret;

      work = await GitWork.clone(`${origin}/git/${slug}.git`, secret);
      const commitV1 = await commitFiles(
        work,
        {
          "nexus.preview.json": previewDeclarationJson(),
          "server.mjs": previewServerScript("v1"),
        },
        "add preview server v1",
      );
      await work.push(secret);

      // 3. 在 /dev 通道二启动预览，轮询至运行中，核对提交号、到期时间与同源打开链接。
      await panel.getByRole("button", { name: "启动", exact: true }).click();
      await expect(panel).toContainText("运行中", { timeout: 30_000 });
      await expect(panel).toContainText(commitV1.slice(0, 8));
      await expect(panel).toContainText(/\d{4}-\d{2}-\d{2}/);

      const openLink = panel.getByRole("link", { name: "打开预览" });
      await expect(openLink).toHaveAttribute("href", `/preview/${slug}/`);
      await expect(openLink).toHaveAttribute("target", "_blank");
      await expect(openLink).toHaveAttribute("rel", "noopener noreferrer");

      // 4. 新标签打开同源 /preview/<slug>/，校验页面正文、平台身份头、Cookie 剥离与 WS 回声（PR-19）。
      const popupPromise = context.waitForEvent("page");
      await openLink.click();
      const previewPage = await popupPromise;
      await previewPage.waitForLoadState("domcontentloaded");
      await expect(previewPage).toHaveURL(new RegExp(`/preview/${slug}/$`));
      await expect(previewPage.locator("#ver")).toHaveText("preview-e2e-v1", { timeout: 15_000 });
      await expect(previewPage.locator("#meta")).toHaveText(
        `user:${ACCOUNTS.main.username}|role:admin|preview:1|prefix:/preview/${slug}|cookie:none`,
      );

      const wsEcho = await previewPage.evaluate(async (targetSlug) => {
        const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
        const ws = new WebSocket(`${proto}//${window.location.host}/preview/${targetSlug}/ws`);
        return await new Promise<string>((resolve, reject) => {
          const timer = window.setTimeout(() => reject(new Error("ws timeout")), 10_000);
          ws.addEventListener("open", () => ws.send("ping-d2"));
          ws.addEventListener("message", (event) => {
            window.clearTimeout(timer);
            const data = String(event.data);
            ws.close();
            resolve(data);
          });
          ws.addEventListener("error", () => {
            window.clearTimeout(timer);
            reject(new Error("ws error"));
          });
        });
      }, slug);
      expect(wsEcho).toBe("echo:ping-d2");
      await previewPage.close();

      // 5. 推入新提交 v2，点「核对版本」亮「落后于最新提交」标，再点「更新重启」追平提交。
      const commitV2 = await commitFiles(
        work,
        { "server.mjs": previewServerScript("v2") },
        "bump preview server to v2",
      );
      await work.push(secret);

      await panel.getByRole("button", { name: "核对版本", exact: true }).click();
      await expect(panel).toContainText("落后于最新提交", { timeout: 15_000 });
      await expect(panel).toContainText(commitV2.slice(0, 8));

      await panel.getByRole("button", { name: "更新重启", exact: true }).click();
      await expect(panel.getByText("落后于最新提交")).toHaveCount(0, { timeout: 30_000 });
      await expect(panel).toContainText("运行中", { timeout: 30_000 });
      await expect(panel).toContainText(commitV2.slice(0, 8));

      const afterRestartRes = await page.request.get(`/preview/${slug}/`);
      expect(afterRestartRes.status()).toBe(200);
      expect(await afterRestartRes.text()).toContain("preview-e2e-v2");

      // 6. 打开日志抽屉，验真实输出、手动刷新与 Esc 关闭（零原生弹窗）。
      await panel.getByRole("button", { name: "查看日志", exact: true }).click();
      const dialog = logDialog(page);
      await expect(dialog).toBeVisible({ timeout: 15_000 });
      await expect(dialog).toContainText("preview-e2e-ready version=v2", { timeout: 15_000 });
      await dialog.getByRole("button", { name: "刷新", exact: true }).click();
      await expect(dialog).toContainText("preview-e2e-ready version=v2");
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();

      // 7. 打开工程详情页 /projects/$projectId，验同款面板、深色主题、430px 零横向溢出与零内联 style。
      await page.goto(`/projects/${projectId}`);
      const detailPanel = previewPanel(page);
      await expect(detailPanel).toBeVisible({ timeout: 15_000 });
      await expect(detailPanel).toContainText("运行中", { timeout: 15_000 });
      await expect(detailPanel).toContainText(commitV2.slice(0, 8));
      expect(await detailPanel.locator("[style]").count()).toBe(0);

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

      // 8. 两步确认停止：第一下进入确认态不立即停机，第二下停止成功并恢复禁用态。
      await detailPanel.getByRole("button", { name: "停止", exact: true }).click();
      const confirmBtn = detailPanel.getByRole("button", { name: /再点一次确认/ });
      await expect(confirmBtn).toBeVisible();
      await expect(detailPanel).toContainText("运行中");
      await confirmBtn.click();
      await expect(detailPanel).toContainText("已停止", { timeout: 20_000 });
      await expect(detailPanel.getByRole("button", { name: "打开预览" })).toBeDisabled();

      clean();
    } finally {
      await page.request.post(`/api/v1/projects/${projectId}/preview/stop`).catch(() => undefined);
      if (sandboxId !== "") {
        await page.request
          .post(`/api/v1/projects/${projectId}/sandboxes/${sandboxId}/discard`, {
            data: { force: true },
          })
          .catch(() => undefined);
      }
      if (work !== null) await work.remove();
      if (tokenId !== "") {
        await page.request.delete(`/api/v1/access-tokens/${tokenId}`).catch(() => undefined);
      }
      await page.request.delete(`/api/v1/projects/${projectId}`).catch(() => undefined);
    }
  });

  test("faceMode=prod 模式下工程详情页不挂载开发预览面板且零 /preview 请求", async ({
    browser,
    page,
    baseURL,
  }) => {
    test.setTimeout(60_000);
    const cleanAdmin = watchForMistakes(page);
    await signIn(page, ACCOUNTS.main);

    const retry = String(test.info().retry);
    const slug = `e2e-prv-prod-${stamp}-${retry}`;
    const made = await page.request.post("/api/v1/projects", {
      data: { slug, displayName: `生产面预览护栏 ${stamp}-${retry}`, avatar: "" },
    });
    expect(made.status()).toBe(201);
    const projectId = ((await made.json()) as { project: { id: string } }).project.id;
    cleanAdmin();

    const prodCtx = await browser.newContext(baseURL === undefined ? {} : { baseURL });
    try {
      const prodPage = await prodCtx.newPage();
      const cleanProd = watchForMistakes(prodPage);
      await prodPage.route("**/api/v1/auth/oidc/status", (route) =>
        route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ enabled: false, providerName: "SSO", faceMode: "prod" }),
        }),
      );
      const sent = recordRequests(prodPage);
      await prodPage.goto("/login");
      await fillLoginForm(prodPage, ACCOUNTS.main);
      await prodPage.getByRole("button", { name: "登录", exact: true }).click();
      await expect(prodPage).toHaveURL(/\/apps$/, { timeout: 15_000 });
      await prodPage.goto(`/projects/${projectId}`);
      await expect(prodPage.getByRole("heading", { level: 1, name: /生产面预览护栏/ })).toBeVisible(
        { timeout: 15_000 },
      );
      await expect(previewPanel(prodPage)).toHaveCount(0);
      await prodPage.reload();
      await expect(prodPage.getByRole("heading", { level: 1, name: /生产面预览护栏/ })).toBeVisible(
        { timeout: 15_000 },
      );
      await expect(previewPanel(prodPage)).toHaveCount(0);
      const previewApiOrProxy = sent.filter((req) =>
        /\/api\/v1\/(previews|projects\/[^/]+\/preview)|^https?:\/\/[^/]+\/preview(\/|$)/.test(
          req.url,
        ),
      );
      expect(previewApiOrProxy).toEqual([]);
      cleanProd();
    } finally {
      await prodCtx.close();
      await page.request.delete(`/api/v1/projects/${projectId}`).catch(() => undefined);
    }
  });
});
