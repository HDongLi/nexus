// Server-side dev preview relay end-to-end walkthrough (Phase 2A D2-FE, spec PR-19..PR-20, 2026-12-07):
// Self-contained & concurrency-safe: zero imports from `modules/*` (web-only-via-contract), unique
// timestamped project, real git push via `/git/<slug>.git` with `nexus.preview.json` + minimal Node
// HTTP/WS echo script, real `/preview/<slug>/` tab + WebSocket echo through Vite proxy, stale check,
// restart catch-up, log dialog, `/projects/$projectId` panel, dark theme + 430px narrow fit,
// two-step stop, prod faceMode zero-request guard, and deterministic `finally` cleanup.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { ACCOUNTS } from "./accounts.ts";
import { GitWork, runGit } from "./git-access-kit.ts";
import { expectFitsHorizontally, recordRequests } from "./servers-kit.ts";
import { fillLoginForm, signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

const stamp = Date.now().toString(36);
const previewPanel = (page: Page): Locator => page.getByRole("region", { name: "开发预览" });
const logDialog = (page: Page): Locator => page.getByRole("dialog", { name: "预览运行日志" });

function previewDeclarationJson(): string {
  return JSON.stringify(
    {
      start: "node server.mjs",
      healthPath: "/api/health",
      readyTimeoutSeconds: 30,
    },
    null,
    2,
  );
}

/** 极简回环 HTTP + RFC 6455 WebSocket 回显脚本：仅用 Node 内建模块，零外部依赖。 */
function previewServerScript(version: string): string {
  return `import { createHash } from "node:crypto";
import { createServer } from "node:http";

const VERSION = ${JSON.stringify(version)};
const PORT = Number(process.env.PORT ?? process.env.NEXUS_PREVIEW_PORT ?? "0");
const HOST = process.env.HOST ?? "127.0.0.1";
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeTextFrame(text) {
  const payload = Buffer.from(text, "utf8");
  const header = Buffer.alloc(2);
  header[0] = 0x81;
  header[1] = payload.length;
  return Buffer.concat([header, payload]);
}

const server = createServer((req, res) => {
  const url = req.url ?? "/";
  if (url === "/api/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, version: VERSION }));
    return;
  }
  const user = String(req.headers["x-nexus-user"] ?? "");
  const role = String(req.headers["x-nexus-role"] ?? "");
  const preview = String(req.headers["x-nexus-preview"] ?? "");
  const prefix = String(req.headers["x-forwarded-prefix"] ?? "");
  const hasSession = String(req.headers.cookie ?? "").includes("nexus_session");
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(
    \`<!doctype html><html><body><h1 id="ver">preview-e2e-\${VERSION}</h1><p id="meta">user:\${user}|role:\${role}|preview:\${preview}|prefix:\${prefix}|cookie:\${hasSession ? "leaked" : "none"}</p></body></html>\`,
  );
});

server.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  if (typeof key !== "string" || key === "") {
    socket.destroy();
    return;
  }
  const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      \`Sec-WebSocket-Accept: \${accept}\`,
      "",
      "",
    ].join("\\r\\n"),
  );
  let buf = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      const len = buf[1] & 0x7f;
      if (len >= 126) return;
      const need = 2 + (masked ? 4 : 0) + len;
      if (buf.length < need) return;
      const mask = masked ? buf.subarray(2, 6) : null;
      const payload = Buffer.from(buf.subarray(masked ? 6 : 2, need));
      buf = buf.subarray(need);
      if (mask) {
        for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
      }
      if (opcode === 0x08) {
        socket.end();
        return;
      }
      if (opcode === 0x01) {
        socket.write(encodeTextFrame("echo:" + payload.toString("utf8")));
      }
    }
  });
  socket.on("error", () => socket.destroy());
});

const shutdown = () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 200).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

server.listen(PORT, HOST, () => {
  console.log(\`preview-e2e-ready version=\${VERSION}\`);
});
`;
}

async function commitFiles(
  work: GitWork,
  files: Record<string, string>,
  message: string,
): Promise<string> {
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(work.dir, name), content, "utf8");
  }
  const opts = { secret: undefined, emptyConfig: work.emptyConfig };
  const added = await runGit(work.dir, opts, ["add", "-A"]);
  if (added.code !== 0) throw new Error(`git add 失败：${added.output}`);
  const committed = await runGit(work.dir, opts, ["commit", "-q", "-m", message]);
  if (committed.code !== 0) throw new Error(`git commit 失败：${committed.output}`);
  const head = await runGit(work.dir, opts, ["rev-parse", "HEAD"]);
  if (head.code !== 0) throw new Error(`git rev-parse 失败：${head.output}`);
  return head.output.trim();
}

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

      // 1. 尚无 nexus.preview.json 时点击启动：422 缺少预览声明在卡内以 Notice tone="error"（含请求号）常显。
      await page.goto(`/dev?project=${projectId}`);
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

      // 3. 在 /dev 启动预览，轮询至运行中，核对提交号、到期时间与同源打开链接。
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
      // 无论中途是否失败均幂等停机释放端口、清理临时工作区与沙盒、吊销临时令牌并删工程。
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
