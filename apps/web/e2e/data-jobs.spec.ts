// The data jobs page the way a colleague uses it (spec DJ-81, design 09 "端到端", 2026-12-04 T-0090): six steps that build
// on each other, so they are pinned to run in order inside one worker. The backend is the real one with the in-repo fake
// handoff executor (playwright.config.ts: SERVERS_EXECUTOR=fake); the project's own web page is a real HTTP service started by
// the kit (data-jobs-site.ts), reachable under the page's own origin through the dev server's proxy.
// Two tabs of one browser context share the cookie: the data page stays open and polls (spec DJ-80), the project's page uploads.
// The project, the server, the account and the file names carry this run's stamp (seeded and cleared by data-jobs-kit.ts).
import { expect, test, type BrowserContext, type Page, type TestInfo } from "@playwright/test";
import { rmSync } from "node:fs";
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
  stagedFile,
  stageOf as the,
  rememberStage,
  takeStage,
  uploadChunked,
  uploadWhole,
} from "./data-jobs-kit.ts";
import { emptyCase, jobNamed, resumeWithRange, walkthroughNarrow } from "./data-jobs-steps.ts";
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
    // 工单的状态变了 5 秒内页面要跟着变（规格 DJ-80）：从工程的网页记下「收齐」那一刻起算，数据页这一轮轮询还没到的话下一轮就带回来。
    const shown = Date.now();
    await page.bringToFront();
    const row = jobRow(page, "小文件.txt");
    await expect(row).toBeVisible({ timeout: 5_000 });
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
    await expect(row).toBeVisible({ timeout: 5_000 });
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
    // 让导入接口挂住：第一条停在「在跑」，后面的排在它后面（全平台同时只跑一条），这样才有一条排队的可取消。
    the().site.set("ingest", { hang: true });
    await uploadWhole(site, "挡路的.bin", Buffer.from("blocker"));
    await page.bringToFront();
    await expect(jobRow(page, "挡路的.bin")).toContainText("在跑", { timeout: 15_000 });
    // 等工程的接口真被调到（挂在这一次调用上），之后的计数才作数。
    await expect
      .poll(
        () =>
          the()
            .site.calls.filter((item) => item.kind === "ingest")
            .at(-1)?.body,
      )
      .toMatchObject({ filename: "挡路的.bin" });
    const callsBefore = the().site.count("ingest");
    await site.bringToFront();
    await uploadWhole(site, "要取消的.bin", Buffer.from("cancel me"));
    await page.bringToFront();
    const queued = jobRow(page, "要取消的.bin");
    // 轮询周期 5 秒，满载 CI 给 15 秒余量（2026-12-06）。
    await expect(queued).toContainText("排队", { timeout: 15_000 });
    await queued.getByRole("button", { name: "取消 要取消的.bin" }).click();
    await expect(queued).toContainText("已取消", { timeout: 10_000 });
    await expect(
      settledPanel(page).locator("li").filter({ hasText: "要取消的.bin" }),
    ).toBeVisible();
    expect(the().site.count("ingest")).toBe(callsBefore);
    expect(the().site.calls.some((item) => item.staged?.toString("utf8") === "cancel me")).toBe(
      false,
    );
    // 在跑的取消不了（规格 DJ-37）：那一行没有「取消」。
    await expect(jobRow(page, "挡路的.bin").getByRole("button", { name: /^取消/ })).toHaveCount(0);
    // 已取消的导入不给「重试」（2026-12-04 审查 D-01，编排者裁定）：取消时暂存里的文件已删，点了必被拒。
    // 上面已等到这一行写着「已取消」（重试和它是同一帧按状态画出来的），这里断言那一行上没有重试按钮。
    await expect(queued.getByRole("button", { name: "重试 要取消的.bin" })).toHaveCount(0);
    the().site.release("ingest");
    await expect(jobRow(page, "挡路的.bin")).toContainText("完成", { timeout: 15_000 });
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
    the().site.set("ingest", { status: 500 });
    await uploadWhole(site, "会失败的.bin", Buffer.from("will fail"));
    await page.bringToFront();
    const failed = jobRow(page, "会失败的.bin");
    await expect(failed).toContainText("失败", { timeout: 15_000 });
    await expect(failed).toContainText("工程的导入接口回应了 HTTP 500");
    // 重试之后要看得见「又排队」：先让另一条挂住在跑，重试的这条就停在排队（同第 4 步的办法），再放开。
    the().site.set("ingest", { hang: true });
    await site.bringToFront();
    await uploadWhole(site, "再挡一路.bin", Buffer.from("blocker again"));
    await page.bringToFront();
    await expect(jobRow(page, "再挡一路.bin")).toContainText("在跑", { timeout: 15_000 });
    await expect
      .poll(
        () =>
          the()
            .site.calls.filter((item) => item.kind === "ingest")
            .at(-1)?.body,
      )
      .toMatchObject({ filename: "再挡一路.bin" });
    await failed.getByRole("button", { name: "重试 会失败的.bin" }).click();
    await expect(failed).toContainText("排队", { timeout: 5_000 });
    await expect(failed).toContainText("第 2 次");
    await expect(failed).not.toContainText("HTTP 500");
    the().site.set("ingest", { status: 200 });
    the().site.release("ingest");
    await expect(failed).toContainText("完成", { timeout: 15_000 });
    await expect(jobRow(page, "再挡一路.bin")).toContainText("完成", { timeout: 15_000 });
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
    the().site.set("ingest", { status: 500 });
    await uploadWhole(site, "暂存没了.bin", Buffer.from("lost staging"));
    await page.bringToFront();
    const row = jobRow(page, "暂存没了.bin");
    await expect(row).toContainText("失败", { timeout: 15_000 });
    // 直接把暂存里那个文件删掉（集成测试 data-jobs-actions 的做法）：页面没法预先知道，点了被拒之后才知道（裁决 8）。
    const jobId = await jobNamed(page, "暂存没了.bin");
    rmSync(stagedFile(jobId, "暂存没了.bin"));
    the().site.set("ingest", { status: 200 });
    await row.getByRole("button", { name: "重试 暂存没了.bin" }).click();
    await expect(row).toContainText("暂存已清理", { timeout: 10_000 });
    await expect(row).toContainText("暂存已清理，请重新上传");
    await expect(row.getByRole("button", { name: "重试 暂存没了.bin" })).toBeDisabled();
    await expect(row).toContainText("失败");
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
