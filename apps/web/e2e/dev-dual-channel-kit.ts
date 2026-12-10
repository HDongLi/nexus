// Helpers for the dual-channel `/dev` + OpenHands end-to-end walkthrough (2026-12-10, T-0114 design 1B §8):
// Manages temporary OpenHands default assistant lifecycle (serial `chromium-platform`), seeds a project
// repository with `nexus.preview.json`, a minimal loopback HTTP server, and `nexus.deploy.json`, and
// exposes semantic locators for Channel 1 (`探索与问答`) and Channel 2 (`施工工位`).
import { expect, type Locator, type Page } from "@playwright/test";
import { readConfigs, type Created } from "./assistants-kit.ts";
import {
  declaration,
  ensureBinding,
  ensureProject,
  ensureServer,
  pushFiles,
  type DeployProject,
} from "./deploy-kit.ts";

export const askPanel = (page: Page): Locator =>
  page.getByRole("region", { name: "探索与问答通道" });
export const topicTabs = (page: Page): Locator =>
  page.getByRole("tablist", { name: "讨论主题列表" });
export const askFlow = (page: Page): Locator => askPanel(page).getByLabel("消息流");
export const handoffSection = (page: Page): Locator =>
  page.getByRole("region", { name: "按当前讨论新建沙盒施工" });
export const dispatchBar = (page: Page): Locator =>
  page.getByRole("region", { name: "施工快派栏" });
export const previewRegion = (page: Page): Locator =>
  page.getByRole("region", { name: "开发预览" });
export const workstationList = (page: Page): Locator =>
  page.getByRole("list", { name: "施工工位列表" });
export const mergedList = (page: Page): Locator =>
  page.getByRole("list", { name: "近期已合入工位列表" });

function minimalPreviewServer(): string {
  return `import { createServer } from "node:http";
const port = Number(process.env.PORT ?? process.env.NEXUS_PREVIEW_PORT ?? "0");
const host = process.env.HOST ?? "127.0.0.1";
const srv = createServer((req, res) => {
  if ((req.url ?? "/") === "/api/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, version: "1.0.0" }));
    return;
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end("<!doctype html><html><body><h1>dual-channel-preview-ok</h1></body></html>");
});
process.on("SIGTERM", () => srv.close(() => process.exit(0)));
srv.listen(port, host);
`;
}

export interface DualChannelFixture {
  project: DeployProject;
  bindingId: string;
  assistantId: string;
}

/**
 * 登记一个 OpenHands 助手并设为本串行套件期间的默认助手，同时建好带预览声明、部署声明与假服务器绑定的隔离工程。
 */
export async function setupDualChannelFixture(
  page: Page,
  mine: Created,
  tag: string,
): Promise<DualChannelFixture> {
  const before = await readConfigs(page);
  if (mine.originalDefaultId === "") {
    mine.originalDefaultId = before.find((item) => item.isDefault)?.id ?? "";
  }

  const createdAssistant = await page.request.post("/api/v1/assistants", {
    data: {
      name: `OpenHands-Dual-${tag}`,
      adapter: "openhands",
      command: [],
      model: "claude-sonnet-4-5",
      skills: ["repo-guide"],
    },
  });
  expect(createdAssistant.status()).toBe(201);
  const assistantId = ((await createdAssistant.json()) as { assistant: { id: string } }).assistant
    .id;
  mine.assistants.push(assistantId);

  const setDef = await page.request.patch(`/api/v1/assistants/${assistantId}`, {
    data: { isDefault: true },
  });
  expect(setDef.status()).toBe(200);

  const project = await ensureProject(page, `dc-proj-${tag}`, `双通道联调 ${tag}`);
  await pushFiles(
    project.id,
    {
      "README.md": "# Dual Channel Project\n",
      "server.mjs": minimalPreviewServer(),
      "nexus.preview.json": JSON.stringify({
        start: "node server.mjs",
        healthPath: "/api/health",
        readyTimeoutSeconds: 30,
      }),
      "nexus.deploy.json": declaration({ start: "node server.mjs", healthPath: "/api/health" }),
    },
    "seed preview and deploy declarations",
  );

  const serverId = await ensureServer(page, `双通道假服-${tag}`, `dc-${tag}.internal`);
  const binding = await ensureBinding(page, project.id, serverId);

  return { project, bindingId: binding.id, assistantId };
}

/** 断言指定元素及其后代不存在 `#000` / `rgb(0, 0, 0)` 黑框终端背景。 */
export async function expectZeroBlackBox(root: Locator): Promise<void> {
  const hasBlack = await root.evaluate((el) => {
    const nodes = [el, ...Array.from(el.querySelectorAll("*"))];
    return nodes.some((node) => {
      const bg = window.getComputedStyle(node).backgroundColor;
      return bg === "rgb(0, 0, 0)" || bg === "rgba(0, 0, 0, 1)";
    });
  });
  expect(hasBlack, "步骤与消息流严禁出现 #000 纯黑终端背景").toBe(false);
}

/** 展开工位「执行步骤流」抽屉，核验相对路径工具配对卡、无黑框、无绝对路径、打断与两步停止（E2E-6 ④）。 */
export async function verifyDrawerStepsAndControls(card: Locator): Promise<void> {
  await card.getByRole("button", { name: /执行步骤流/ }).click();
  const stepStream = card.getByLabel("工位执行步骤流");
  await expect(stepStream).toContainText("file_editor", { timeout: 15_000 });
  await expect(stepStream).toContainText("README.md");
  await stepStream
    .getByRole("button", { name: /file_editor/ })
    .first()
    .click();
  await expect(stepStream).toContainText("README ok");
  await expectZeroBlackBox(stepStream);
  expect(await stepStream.innerText()).not.toContain("nexus-e2e");

  await card
    .getByLabel("消息", { exact: true })
    .fill("长步骤测试 FAKE_LONG FAKE_NO_COMMIT FAKE_NO_RECEIPT");
  await card.getByRole("button", { name: "发送", exact: true }).click();
  await expect(card.getByRole("button", { name: "打断", exact: true })).toBeVisible({
    timeout: 15_000,
  });
  await card.getByRole("button", { name: "打断", exact: true }).click();
  await card.getByRole("button", { name: "停止", exact: true }).click();
  await card.getByRole("button", { name: /^再点一次停止/ }).click();
  await expect(card).toContainText("没起", { timeout: 15_000 });
}

/** 清理本串行套件创建的全部临时工程（先停预览、停会话、强废沙盒）并恢复原默认助手。 */
export async function cleanupDualChannelSuite(
  page: Page,
  prefix: string,
  originalDefaultId: string,
): Promise<void> {
  if (originalDefaultId !== "") {
    await page.request
      .patch(`/api/v1/assistants/${originalDefaultId}`, { data: { isDefault: true } })
      .catch(() => undefined);
  }
  const listed = await page.request.get("/api/v1/projects");
  if (listed.status() !== 200) return;
  const projects = (
    (await listed.json()) as { projects: Array<{ id: string; slug: string }> }
  ).projects.filter((p) => p.slug.startsWith(prefix));
  for (const proj of projects) {
    await page.request.post(`/api/v1/projects/${proj.id}/preview/stop`).catch(() => undefined);
    const sbRes = await page.request.get(`/api/v1/projects/${proj.id}/sandboxes`);
    if (sbRes.status() === 200) {
      const sbs = ((await sbRes.json()) as { sandboxes: Array<{ id: string; state: string }> })
        .sandboxes;
      for (const sb of sbs.filter((b) => b.state !== "merged" && b.state !== "discarded")) {
        await page.request
          .post(`/api/v1/projects/${proj.id}/sandboxes/${sb.id}/discard`, { data: { force: true } })
          .catch(() => undefined);
      }
    }
    const sesRes = await page.request.get(`/api/v1/projects/${proj.id}/sessions`);
    if (sesRes.status() === 200) {
      const sessions = (
        (await sesRes.json()) as { sessions: Array<{ id: string; status: string }> }
      ).sessions;
      for (const s of sessions.filter((x) => x.status !== "stopped")) {
        await page.request
          .post(`/api/v1/projects/${proj.id}/sessions/${s.id}/stop`)
          .catch(() => undefined);
      }
    }
  }
}
