// Dual-channel `/dev` + OpenHands full closed-loop walkthrough (2026-12-10, T-0114 design 1B §8 E2E-3..E2E-7):
// Runs in serial `chromium-platform` so switching the default assistant to OpenHands never disturbs parallel
// NDJSON fake-assistant specs, and restores `originalDefaultId` in `afterAll`.
import { expect, test } from "@playwright/test";
import { ACCOUNTS } from "./accounts.ts";
import type { Created } from "./assistants-kit.ts";
import { canReleaseOnce } from "./deploy-kit.ts";
import {
  askFlow,
  askPanel,
  cleanupDualChannelSuite,
  dispatchBar,
  expectZeroBlackBox,
  handoffSection,
  mergedList,
  previewRegion,
  setupDualChannelFixture,
  topicTabs,
  verifyDrawerStepsAndControls,
  workstationList,
} from "./dev-dual-channel-kit.ts";
import { expectFitsHorizontally, recordRequests } from "./servers-kit.ts";
import { signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

const stamp = Date.now().toString(36);
const mine: Created = { assistants: [], originalDefaultId: "" };

test.describe.serial("双通道工作台与 OpenHands 一体化闭环（E2E-3..E2E-7）", () => {
  test.afterAll(async ({ browser }) => {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await signIn(page, ACCOUNTS.main);
      await cleanupDualChannelSuite(page, `dc-proj-${stamp}`, mine.originalDefaultId);
    } finally {
      await context.close();
    }
  });

  test("E2E-3 & E2E-4 & E2E-6 & E2E-7：多主题问答停止续聊、/sessions 深链、零弹窗转沙盒与四件套同屏闭环", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const clean = watchForMistakes(page);
    let nativeDialogCount = 0;
    page.on("dialog", (d) => {
      nativeDialogCount += 1;
      void d.dismiss();
    });

    await signIn(page, ACCOUNTS.main);
    const tag = `${stamp}-a-${String(test.info().retry)}`;
    const { project } = await setupDualChannelFixture(page, mine, tag);

    // ---- E2E-3：通道一多主题问答、非法短名拦截、停止态直接发追问自动唤醒续聊 ----
    await page.goto(`/dev?project=${project.id}`);
    await expect(askPanel(page)).toBeVisible({ timeout: 15_000 });
    await expect(topicTabs(page).getByRole("tab", { name: /主会话/ })).toBeVisible({
      timeout: 15_000,
    });
    await expect(askFlow(page)).toContainText("已就绪，发第一条消息开始。");

    await askPanel(page)
      .getByRole("button", { name: /\+ 新建主题/ })
      .click();
    await askPanel(page).getByLabel("新主题名称").fill("非法中文名");
    await askPanel(page).getByRole("button", { name: "创建主题", exact: true }).click();
    await expect(askPanel(page).getByRole("alert")).toContainText("1 到 40 个字母");

    await askPanel(page).getByLabel("新主题名称").fill("export-plan");
    await askPanel(page).getByRole("button", { name: "创建主题", exact: true }).click();
    await expect(page).toHaveURL(/channel=ask&session=[0-9a-f-]{36}/, { timeout: 15_000 });
    const chatSessionId = new URL(page.url()).searchParams.get("session") ?? "";
    expect(chatSessionId).not.toBe("");

    await askPanel(page).getByLabel("消息", { exact: true }).fill("请梳理导出模块方案");
    await askPanel(page).getByRole("button", { name: "发送", exact: true }).click();
    await expect(askFlow(page)).toContainText("收到（第 1 轮，技能 1 项）：请梳理导出模块方案", {
      timeout: 20_000,
    });
    await expect(askFlow(page)).toContainText("file_editor");
    await expect(askFlow(page)).toContainText("README.md");
    await expectZeroBlackBox(askFlow(page));

    // 两步确认停止会话，随后不点启动直接发追问 -> 自动经 conversation_id 唤醒回第 2 轮且历史保留。
    await askPanel(page).getByRole("button", { name: "停止会话", exact: true }).click();
    await askPanel(page)
      .getByRole("button", { name: /^再点一次确认/ })
      .click();
    await expect(askPanel(page)).toContainText("没起", { timeout: 15_000 });
    await expect(askPanel(page).getByRole("button", { name: "停止会话", exact: true })).toHaveCount(
      0,
    );

    await askPanel(page).getByLabel("消息", { exact: true }).fill("请补充错误恢复细节");
    await askPanel(page).getByRole("button", { name: "发送", exact: true }).click();
    await expect(askFlow(page)).toContainText("收到（第 2 轮，技能 1 项）：请补充错误恢复细节", {
      timeout: 20_000,
    });
    await expect(askFlow(page)).toContainText("请梳理导出模块方案");

    // ---- E2E-7：/sessions/$projectId 共享无黑框步骤卡与「在工作台打开」双向深链 ----
    await page.goto(`/sessions/${project.id}?session=${chatSessionId}`);
    const legacyFlow = page.getByLabel("消息流", { exact: true });
    await expect(legacyFlow).toContainText("收到（第 2 轮", { timeout: 15_000 });
    await expectZeroBlackBox(legacyFlow);
    await page.getByRole("link", { name: "在工作台打开" }).click();
    await expect(page).toHaveURL(
      new RegExp(`/dev\\?project=${project.id}&channel=ask&session=${chatSessionId}$`),
      { timeout: 15_000 },
    );

    // ---- E2E-4：「按当前讨论新建沙盒施工」零原生弹窗内联预填与 sourceSessionId 溯源 ----
    await expect(askFlow(page)).toContainText("收到（第 2 轮", { timeout: 15_000 });
    await askPanel(page).getByRole("button", { name: "按当前讨论新建沙盒施工" }).first().click();
    await expect(handoffSection(page)).toBeVisible();
    await expect(handoffSection(page).getByLabel("任务短名")).toHaveValue("export-plan");
    await expect(handoffSection(page).getByLabel("首条施工指令摘要")).toHaveValue(/export-plan/);

    const capturedSandboxBodies: Array<Record<string, unknown>> = [];
    page.on("request", (req) => {
      if (
        req.method() === "POST" &&
        req.url().endsWith(`/api/v1/projects/${project.id}/sandboxes`)
      ) {
        capturedSandboxBodies.push(JSON.parse(req.postData() ?? "{}") as Record<string, unknown>);
      }
    });

    const recordedOnBuild = recordRequests(page);
    await handoffSection(page).getByRole("button", { name: "立即开沙盒施工" }).click();
    await expect(page).toHaveURL(/channel=build&sandbox=[0-9a-f-]{36}/, { timeout: 20_000 });
    expect(capturedSandboxBodies[0]?.sourceSessionId).toBe(chatSessionId);
    expect(nativeDialogCount).toBe(0);

    const sandboxId = new URL(page.url()).searchParams.get("sandbox") ?? "";
    const card = workstationList(page).locator("li").filter({ hasText: "export-plan" });
    await expect(card).toContainText("源自讨论：export-plan", { timeout: 15_000 });
    await expect(card).toContainText("完工待合入", { timeout: 30_000 });

    // ---- E2E-6：单工位同屏四件套（① 预览 + ② 6 键回执 + ③ 两步确认 + ④ 懒加载无黑框步骤抽屉） ----
    const sbListRes = await page.request.get(`/api/v1/projects/${project.id}/sandboxes`);
    const sbList = (await sbListRes.json()) as {
      sandboxes: Array<{ id: string; sessionId: string }>;
    };
    const sbSessionId = sbList.sandboxes.find((b) => b.id === sandboxId)?.sessionId ?? "";
    expect(sbSessionId).not.toBe("");
    expect(
      recordedOnBuild.filter(
        (r) =>
          r.url.includes(`/sessions/${sbSessionId}/transcript`) ||
          r.url.includes(`/sessions/${sbSessionId}/stream`),
      ),
      "折叠态严禁订阅轨迹或 SSE",
    ).toEqual([]);

    // ① 同源实时预览 PreviewPanel 启动与停止。
    await previewRegion(page).getByRole("button", { name: "启动", exact: true }).click();
    await expect(previewRegion(page)).toContainText("运行中", { timeout: 30_000 });
    await expect(previewRegion(page).getByRole("link", { name: "打开预览" })).toHaveAttribute(
      "href",
      `/preview/${project.slug}/`,
    );
    await previewRegion(page).getByRole("button", { name: "停止", exact: true }).click();
    await previewRegion(page)
      .getByRole("button", { name: /再点一次确认/ })
      .click();
    await expect(previewRegion(page)).toContainText("已停止", { timeout: 20_000 });

    // ② 6 键完工回执卡（status、report、asks/无、emits、text、formatLocalTime(at)）。
    const receiptBox = card.getByRole("region", { name: "工位完工回执" });
    await expect(receiptBox).toContainText("完工", { timeout: 15_000 });
    await expect(receiptBox).toContainText("沙盒改动已提交");
    await expect(receiptBox).toContainText("openhands-1.txt");
    await expect(receiptBox).toContainText("写入并提交任务文件");
    await expect(receiptBox).toContainText("已完成本轮沙盒变更。");
    await expect(receiptBox).toContainText(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);

    // ④ 展开「执行步骤流」抽屉：核验 StepPairCard 相对路径、无黑框、无绝对路径、打断与两步停止。
    await verifyDrawerStepsAndControls(card);

    // ③ 未合入领先提交受 sessions_sandbox_unmerged 保护闸拦截并解锁「强制废弃」；随后执行两步「合入」与两步「发布」。
    await card.getByRole("button", { name: "废弃", exact: true }).click();
    await card.getByRole("button", { name: /^再点一次废弃/ }).click();
    await expect(card.getByRole("button", { name: "强制废弃", exact: true })).toBeVisible({
      timeout: 15_000,
    });

    await card.getByRole("button", { name: "合入", exact: true }).click();
    await card.getByRole("button", { name: /^再点一次合入/ }).click();
    await expect(page.getByText("近期已合入（1）")).toBeVisible({ timeout: 20_000 });
    await page.getByText("近期已合入（1）").click();
    const mergedCard = mergedList(page).locator("li").filter({ hasText: "export-plan" });
    await expect(mergedCard).toContainText("已合入主干提交");

    await mergedCard.getByRole("button", { name: "发布", exact: true }).click();
    await expect(mergedCard.getByRole("button", { name: /^确认发布/ })).toBeVisible({
      timeout: 15_000,
    });
    if (canReleaseOnce) {
      await mergedCard.getByRole("button", { name: /^确认发布/ }).click();
      await expect(mergedCard.getByRole("region", { name: "工位发布进度" })).toContainText("成功", {
        timeout: 30_000,
      });
    }

    // 点「源自讨论：export-plan」一键回跳通道一对应会话。
    await mergedCard.getByRole("button", { name: /源自讨论：export-plan/ }).click();
    await expect(page).toHaveURL(new RegExp(`channel=ask&session=${chatSessionId}$`));
    clean();
  });

  test("E2E-5：通道二四阶段流转（排队中 → 沙盒施工中 → 受阻待确认 → 完工待合入）、点选 asks 解阻与 430×932 适配", async ({
    page,
  }) => {
    test.setTimeout(150_000);
    const clean = watchForMistakes(page);
    await signIn(page, ACCOUNTS.main);

    const tag = `${stamp}-b-${String(test.info().retry)}`;
    const { project } = await setupDualChannelFixture(page, mine, tag);

    await page.goto(`/dev?project=${project.id}&channel=build`);
    await expect(dispatchBar(page)).toBeVisible({ timeout: 15_000 });

    // 1. 一句话快派入队 -> 立即见「排队中」，派发开沙盒后转「沙盒施工中」且同一任务只渲染单张去重工位卡。
    const taskPrompt = "四阶段流转实测 FAKE_NO_COMMIT FAKE_NO_RECEIPT";
    await dispatchBar(page).getByLabel("施工任务说明").fill(taskPrompt);
    await dispatchBar(page).getByRole("button", { name: "加入队列", exact: true }).click();

    const rows = workstationList(page).locator("li").filter({ hasText: "四阶段流转实测" });
    await expect(rows).toHaveCount(1, { timeout: 15_000 });
    await expect(rows.first()).toContainText(/排队中|沙盒施工中/);
    await expect(rows.first()).toContainText("沙盒施工中", { timeout: 25_000 });
    await expect(rows).toHaveCount(1);

    // 2. 代理发 blocked + 结构化 asks 回执使队列进入 waiting（受阻待确认）。
    const sbRes = await page.request.get(`/api/v1/projects/${project.id}/sandboxes`);
    const activeBox = (
      (await sbRes.json()) as { sandboxes: Array<{ id: string; sessionId: string; state: string }> }
    ).sandboxes.find((b) => b.state !== "merged" && b.state !== "discarded");
    expect(activeBox).toBeDefined();

    await page.request.post(
      `/api/v1/projects/${project.id}/sessions/${activeBox?.sessionId ?? ""}/messages`,
      { data: { text: "请求拍板 FAKE_NO_COMMIT FAKE_BLOCKED" } },
    );

    const card = rows.first();
    // 明确等待 10s 队列节拍将任务真正切入 waiting（reason="代理要人裁决"，工位头退出「沙盒施工中」），避免被内嵌回执卡徽标提前放行（2026-12-10 审查 #190）。
    await expect(card).toContainText("代理要人裁决", { timeout: 30_000 });
    await expect(card).not.toContainText("沙盒施工中");
    await expect(card).toContainText("受阻待确认");
    await expect(card).toContainText("需要确认实现方向", { timeout: 15_000 });
    await expect(card.getByRole("button", { name: "方案甲", exact: true })).toBeVisible();
    await expect(card.getByRole("button", { name: "方案乙", exact: true })).toBeVisible();

    // 3. 点选 asks 候选胶囊「方案甲」并行内发送 -> 自动串调 resume 恢复施工，最终推进至完工待合入 / 已合入。
    const replyRequests = recordRequests(page);
    await card.getByRole("button", { name: "方案甲", exact: true }).click();
    await card.getByRole("button", { name: "发送并继续施工", exact: true }).click();

    await expect
      .poll(
        () =>
          replyRequests.some(
            (r) => r.method === "POST" && /\/queue\/tasks\/[^/]+\/resume$/.test(r.url),
          ),
        { timeout: 15_000 },
      )
      .toBe(true);

    await expect
      .poll(
        async () => {
          const text = await page.getByRole("region", { name: "施工工位看板" }).innerText();
          return text.includes("完工待合入") || text.includes("近期已合入（1）");
        },
        { timeout: 35_000 },
      )
      .toBe(true);

    // 4. 430×932 窄屏视口零横向溢出。
    await page.setViewportSize({ width: 430, height: 932 });
    await expect
      .poll(async () => (await page.locator("aside").first().boundingBox())?.x ?? 0, {
        timeout: 10_000,
      })
      .toBeLessThanOrEqual(-240);
    await expectFitsHorizontally(page);

    clean();
  });
});
