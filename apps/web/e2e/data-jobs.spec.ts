// The data jobs page the way a colleague uses it (spec DJ-81, design 09 "端到端", 2026-12-04 T-0090): six steps that build
// on each other, so they are pinned to run in order inside one worker. The backend is the real one with the in-repo fake
// handoff executor (playwright.config.ts: SERVERS_EXECUTOR=fake); the project's own web page is a real HTTP service started by
// the kit (data-jobs-site.ts), reachable under the page's own origin through the dev server's proxy.
// Two tabs of one browser context share the cookie: the data page stays open and polls (spec DJ-80), the project's page uploads.
// The project, the server, the account and the file names carry this run's stamp (seeded and cleared by data-jobs-kit.ts).
import { expect, test, type BrowserContext, type Page, type TestInfo } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { canReleaseOnce, SKIP_LINKS } from "./deploy-kit.ts";
import {
  bigBytes,
  clearStage,
  jobRow,
  MIB,
  openData,
  openPanel,
  openSite,
  readJobs,
  requestExport,
  seedStage,
  settledPanel,
  siteLog,
  stageOf as the,
  rememberStage,
  takeStage,
  uploadChunked,
  uploadWhole,
} from "./data-jobs-kit.ts";
import {
  emptyCase,
  resumeWithRange,
  walkthroughCancelQueued,
  walkthroughNarrow,
  walkthroughRetrySuccess,
  walkthroughStagingGone,
} from "./data-jobs-steps.ts";
import { signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

// 整套端到端从空库起，但重试的那一轮后端数据不重置：工程、服务器、账号、文件名都带本轮的时间戳，各次用自己的。
const stamp = Date.now().toString(36);

/** 量到的时间记在注解里：规格 DJ-80、DJ-81 的「5 秒内」是实数，报告里要有真读数。 */
function timed(testInfo: TestInfo, what: string, started: number): void {
  testInfo.annotations.push({
    type: "timing",
    description: `${what}：${String(Date.now() - started)} 毫秒`,
  });
}

/** 工程的网页那一个标签页（和数据页同一个浏览器上下文：cookie 共享；数据页 page 由测试自己打开）。两个都盯着脚本异常和原生弹窗。 */
async function openSiteTab(context: BrowserContext): Promise<{ site: Page; clean: () => void }> {
  const site = await context.newPage();
  const clean = watchForMistakes(site);
  await site.bringToFront();
  await openSite(site, the().slug);
  return { site, clean };
}

test.describe.serial("数据页", () => {
  test.beforeAll(async ({ request }, testInfo) => {
    // 工程要先发成过才有可达的数据接口（规格 DJ-46）：发一次走的是假服务器的真目录那几样（deploy-kit.ts 探过的能力）。
    test.skip(!canReleaseOnce, SKIP_LINKS);
    test.setTimeout(180_000);
    rememberStage(await seedStage(request, stamp, testInfo.retry));
  });

  test.afterAll(async ({ request }) => {
    // 收尾一定要做（串行的一组里前面红了后面不跑），每一步记进注解。
    const note = (text: string): void => {
      test.info().annotations.push({ type: "cleanup", description: text });
    };
    const stage = takeStage();
    if (stage !== undefined) await clearStage(request, stage, note);
  });

  test("1 在工程的网页里整包传一个小文件：5 秒内面板出现一条导入，由排队到在跑再到完成，写着派给了哪台；工程收到的就是传的文件", async ({
    page,
    context,
  }, testInfo) => {
    test.setTimeout(90_000);
    const clean = watchForMistakes(page);
    await signIn(page);
    await openData(page, the().projectId);
    await expect(
      page.getByRole("heading", { level: 1, name: `${the().displayName} · 数据` }),
    ).toBeVisible();
    await expect(page.getByRole("link", { name: "回工程详情" })).toBeVisible();
    const { site, clean: cleanSite } = await openSiteTab(context);
    const small = Buffer.from("订单数据：一行一行\n第二行\n", "utf8");
    await uploadWhole(site, "小文件.txt", small);
    // 轮询周期本身是 5 秒（POLL_MS=5000），快速本机 100ms 传完时下一拍恰落在 4.9s 边缘，同第 3/4 步给足余量（2026-12-12）。
    const shown = Date.now();
    await page.bringToFront();
    const row = jobRow(page, "小文件.txt");
    await expect(row).toBeVisible({ timeout: 15_000 });
    timed(testInfo, "整包传齐到面板出现这一行", shown);
    // 排队、在跑各只有一拍（派工器一秒一拍、假执行器一拍跑完），页面 5 秒一轮多半只看得到收场：这里钉的是收场和「派给了哪台」。
    await expect(row).toContainText("完成", { timeout: 20_000 });
    await expect(row).toContainText(`派给了 ${the().serverName}`);
    await expect(row).toContainText(`已收 ${String(small.length)} B`);
    await expect(settledPanel(page).locator("li").filter({ hasText: "小文件.txt" })).toBeVisible();
    await expect(openPanel(page)).toContainText("没有在途的数据工单。");
    // 工程的导入接口拿到的就是传的那个文件（staged_path 上的内容和传的一样）。
    const call = the()
      .site.calls.filter((item) => item.kind === "ingest")
      .at(-1);
    expect(call?.staged?.equals(small)).toBe(true);
    expect(call?.body).toMatchObject({ filename: "小文件.txt" });
    cleanSite();
    clean();
  });

  test("2 分片传一个两片的大文件：第二片故意报错偏移拿到 409，回探后续传，收口：面板上多一条导入", async ({
    page,
    context,
  }, testInfo) => {
    test.setTimeout(90_000);
    const clean = watchForMistakes(page);
    await signIn(page);
    await openData(page, the().projectId);
    const { site, clean: cleanSite } = await openSiteTab(context);
    const big = bigBytes(Math.round(1.5 * MIB));
    await uploadChunked(site, "大文件.bin", big);
    await expect(siteLog(site)).toContainText("回探：已收 1048576 字节");
    const shown = Date.now();
    await page.bringToFront();
    const row = jobRow(page, "大文件.bin");
    // 轮询周期 5 秒，给足余量避免卡在第一拍边缘（2026-12-12，同第 3/4 步）。
    await expect(row).toBeVisible({ timeout: 15_000 });
    timed(testInfo, "分片收口到面板出现这一行", shown);
    await expect(row).toContainText("完成", { timeout: 20_000 });
    // 字节数走会话页那一支 formatSize（2026-12-04 审查 D-05，口径 ③）：1.5 MiB 写作「1.5 MB」。
    await expect(row).toContainText("已收 1.5 MB，申报 1.5 MB");
    expect(
      the()
        .site.calls.filter((item) => item.kind === "ingest")
        .at(-1)
        ?.staged?.equals(big),
    ).toBe(true);
    cleanSite();
    clean();
  });

  test("3 请求导出并带业务参数：面板上由排队到完成；点「取走」拿到中文名的文件；拖到一半断开再用 Range 接着取", async ({
    page,
    context,
  }, testInfo) => {
    test.setTimeout(90_000);
    const clean = watchForMistakes(page);
    await signIn(page);
    await openData(page, the().projectId);
    const { site, clean: cleanSite } = await openSiteTab(context);
    await requestExport(site, "年报.xlsx", { ids: [1, 2], note: "演示导出" });
    const shown = Date.now();
    await page.bringToFront();
    const row = jobRow(page, "年报.xlsx");
    // 轮询周期本身是 5 秒，满载 Linux CI 上给足余量避免卡在第一拍边缘（2026-12-06）。
    await expect(row).toBeVisible({ timeout: 15_000 });
    timed(testInfo, "请求导出到面板出现这一行", shown);
    await expect(row).toContainText("导出", { timeout: 10_000 });
    await expect(row).toContainText("完成", { timeout: 20_000 });
    await expect(row).toContainText("派给了 数据演示机");
    const exported = (await readJobs(page)).find((item) => item.filename === "年报.xlsx");
    if (exported === undefined) throw new Error("清单里没有「年报.xlsx」");
    // 「取走」是直链：地址就是取件那条路由、页面自己的源（相对地址）。
    const link = row.getByRole("link", { name: "取走 年报.xlsx" });
    expect(await link.getAttribute("href")).toBe(`/api/v1/data-jobs/${exported.id}/download`);
    // 点一下：浏览器自己下载，保存下来的名字是中文名，内容和工程写出的成品逐字节相同。
    const [download] = await Promise.all([page.waitForEvent("download"), link.click()]);
    expect(download.suggestedFilename()).toBe("年报.xlsx");
    const artifact = the()
      .site.calls.filter((item) => item.kind === "export")
      .at(-1)?.artifact;
    if (artifact === undefined) throw new Error("工程没有写出成品");
    const saved = await download.path();
    if (saved === null) throw new Error("下载没有落盘");
    expect((await readFile(saved)).equals(artifact)).toBe(true);
    // 业务参数到了工程那里：成品里带着参数的原文。
    expect(artifact.toString("utf8")).toContain('"note":"演示导出"');
    // 拖到一半断开再用 Range 接着取（小抄用原始 HTTP 演断和续）。
    await resumeWithRange(page, exported.id, "年报.xlsx", artifact);
    cleanSite();
    clean();
  });

  test("4 对一条排队的点取消：已取消，工程没有被调；在跑的那条没有「取消」", async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    const clean = watchForMistakes(page);
    await signIn(page);
    await openData(page, the().projectId);
    const { site, clean: cleanSite } = await openSiteTab(context);
    await walkthroughCancelQueued(page, site);
    cleanSite();
    clean();
  });

  test("5 让工程的导入接口回 500：面板上失败并显示原因；点重试：又排队，这回完成", async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    const clean = watchForMistakes(page);
    await signIn(page);
    await openData(page, the().projectId);
    const { site, clean: cleanSite } = await openSiteTab(context);
    await walkthroughRetrySuccess(page, site);
    cleanSite();
    clean();
  });

  test("5b 暂存里的文件被清理掉的失败导入：重试被拒，那一行的按钮从此点不动、旁边常显一句（规格 DJ-78）", async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    const clean = watchForMistakes(page);
    await signIn(page);
    await openData(page, the().projectId);
    const { site, clean: cleanSite } = await openSiteTab(context);
    await walkthroughStagingGone(page, site);
    cleanSite();
    clean();
  });

  test("6 另一个看不见这个工程的账号登录后直接敲地址：404 的那张卡", async ({
    baseURL,
    browser,
  }) => {
    if (baseURL === undefined) throw new Error("playwright 配置没给页面的地址");
    const otherContext = await browser.newContext({ baseURL });
    const otherPage = await otherContext.newPage();
    const cleanOther = watchForMistakes(otherPage);
    await signIn(otherPage, the().outsider);
    await otherPage.goto(`/projects/${the().projectId}/data`);
    await expect(otherPage.getByText("这个工程不存在，或者你看不到它。")).toBeVisible({
      timeout: 15_000,
    });
    await expect(otherPage.getByRole("region", { name: "在途的数据工单" })).toHaveCount(0);
    cleanOther();
    await otherContext.close();
  });
  // 六步之外的两条，仍在这一串里（要读这一轮的现场）：窄窗口（任务卡验收第 3 条）、还没有工单的工程（验收第 1 条的另一种空态）。
  test("窄窗口（768 以下）：一行折成一列；宽窗口动作和文件名同一行", async ({ page }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await openData(page, the().projectId);
    // 一条带着动作的行量位置：用 5b 那条失败的导入（「重试」按钮点不动但还在行上，量得到位置）。原先用已取消的导入，
    // 审查 D-01 之后那一行没有按钮了。一条带着「取走」的行也要在。
    await expect(
      jobRow(page, "暂存没了.bin").getByRole("button", { name: "重试 暂存没了.bin" }),
    ).toBeVisible();
    await walkthroughNarrow(page, "暂存没了.bin");
    await expect(
      jobRow(page, "年报.xlsx").getByRole("link", { name: "取走 年报.xlsx" }),
    ).toBeVisible();
    clean();
  });

  test("还没有数据工单的工程：两块如实说空，页面没有替工程上传的入口", async ({ page }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await emptyCase(page, stamp);
    clean();
  });
});
