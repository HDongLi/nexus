// The project docs page the way a colleague uses it (spec PD-56, design 10 "端到端", 2026-12-03 T-0092):
// twelve steps that build on each other, so they are pinned to run in order inside one worker.
// The project, the account and the folder to upload carry this run's stamp (seeded and cleared by project-docs-kit.ts).
import { expect, test } from "@playwright/test";
import { join } from "node:path";
import {
  allSkipRound,
  bomStaysOnSave,
  freshProjectCase,
  moveCopyDragCase,
} from "./project-docs-extra.ts";
import {
  clearDocsStage,
  copiedTexts,
  detailHeading,
  detailUrl,
  docsUrl,
  dropFiles,
  entryList,
  entryRow,
  headCommit,
  listEntries,
  locationBar,
  narrowCase,
  openDocs,
  panel,
  pathNav,
  readDoc,
  releasesOf,
  resumeAfterClosing,
  rememberStage,
  searchList,
  seedDocsStage,
  stageOf as the,
  stubClipboard,
  takeStage,
  textDialog,
  treeNav,
  uploadRow,
} from "./project-docs-kit.ts";
import { signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

// 整套端到端从空库起，但重试的那一轮后端数据不重置：工程、账号、文件夹都带本轮的时间戳，各次用自己的。
const stamp = Date.now().toString(36);

test.describe.serial("工程文档页", () => {
  test.beforeAll(async ({ request }) => {
    rememberStage(await seedDocsStage(request, stamp));
  });

  test.afterAll(async ({ request }) => {
    const stage = takeStage();
    if (stage !== undefined) await clearDocsStage(request, stage);
  });

  test("1 打开文档页：已有的两个文件看得到；位置显示得出来、复制交出去的就是它", async ({
    page,
  }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await openDocs(page, the().projectId);
    // 桩要在整页跳转之后装：登录是一次整页跳转，装早了随旧文档一起没。
    await stubClipboard(page);
    await expect(detailHeading(page, the().displayName)).toHaveText(`${the().displayName} · 文档`);
    await expect(entryRow(page, "已有的说明.txt")).toBeVisible();
    await expect(entryRow(page, "资料包")).toBeVisible();
    await expect(treeNav(page).getByRole("button", { name: "资料包", exact: true })).toBeVisible();
    // 位置只从「给出位置」那条路由来：是这个工程的文档目录（<文档根>/<编号>）。
    const shown = await locationBar(page).locator("code").textContent();
    expect(shown).toContain(join("project-docs", the().projectId));
    await locationBar(page).getByRole("button", { name: "复制" }).click();
    await expect(locationBar(page).getByRole("button", { name: "已复制" })).toBeVisible();
    expect(await copiedTexts(page)).toEqual([shown]);
    await expect(page.getByText("给代理说文档在这里时填它")).toBeVisible();
    clean();
  });

  test("2 新建文件夹：树和条目区立刻出现它；进去；面包屑点「文档根」回去", async ({ page }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await openDocs(page, the().projectId);
    await page.getByRole("button", { name: "新建文件夹", exact: true }).click();
    const input = page.getByRole("textbox", { name: "新文件夹的名字" });
    await input.fill("走查文件夹");
    await input.press("Enter");
    await expect(entryRow(page, "走查文件夹")).toBeVisible();
    await expect(
      treeNav(page).getByRole("button", { name: "走查文件夹", exact: true }),
    ).toBeVisible();
    await entryRow(page, "走查文件夹").getByText("走查文件夹", { exact: true }).click();
    await expect(pathNav(page).getByRole("button", { name: "走查文件夹" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(page.getByText("这个文件夹是空的。")).toBeVisible();
    await pathNav(page).getByRole("button", { name: "文档根" }).click();
    await expect(pathNav(page).getByRole("button", { name: "文档根" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(entryRow(page, "走查文件夹")).toBeVisible();
    clean();
  });

  test("3 新建文件、改名、点开改内容、关掉再点开读回改后的", async ({ page }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await openDocs(page, the().projectId);
    await page.getByRole("button", { name: "新建文件", exact: true }).click();
    const input = page.getByRole("textbox", { name: "新文件的名字" });
    await input.fill("说明.txt");
    await input.press("Enter");
    await expect(entryRow(page, "说明.txt")).toBeVisible();
    await entryRow(page, "说明.txt").getByRole("button", { name: "改名 说明.txt" }).click();
    const rename = page.getByRole("textbox", { name: "把 说明.txt 改成" });
    await rename.fill("改名说明.txt");
    await rename.press("Enter");
    await expect(entryRow(page, "说明.txt")).toHaveCount(0);
    await expect(entryRow(page, "改名说明.txt")).toBeVisible();
    // 点名字打开对话框，改内容，保存（整体覆盖）；保存后那一行的大小跟着变（9 + 1 + 9 个字节）。
    await entryRow(page, "改名说明.txt").getByText("改名说明.txt", { exact: true }).click();
    let dialog = textDialog(page, "改名说明.txt");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel("内容")).toHaveValue("");
    await dialog.getByLabel("内容").fill("第一版\n第二行");
    await dialog.getByRole("button", { name: "保存" }).click();
    await expect(dialog).toBeHidden();
    await expect(entryRow(page, "改名说明.txt")).toContainText("19 B");
    await entryRow(page, "改名说明.txt").getByText("改名说明.txt", { exact: true }).click();
    dialog = textDialog(page, "改名说明.txt");
    await expect(dialog.getByLabel("内容")).toHaveValue("第一版\n第二行");
    await dialog.getByRole("button", { name: "关闭" }).last().click();
    await expect(dialog).toBeHidden();
    clean();
  });

  test("4「从电脑上选」一个三层深的文件夹：传完之后每一层都在同样的相对路径上", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const clean = watchForMistakes(page);
    const { pack, pickDir } = the();
    await signIn(page);
    await openDocs(page, the().projectId);
    await expect(entryRow(page, "已有的说明.txt")).toBeVisible();
    // 合成的拖放带不了目录项：这一步经和拖放同一个收集函数的文件选择框走（规格 PD-56 勘误）。
    await page.locator("input[webkitdirectory]").setInputFiles(join(pickDir, pack));
    await expect(uploadRow(page, `${pack}/外层/中层/内层/最深.txt`)).toContainText("完成", {
      timeout: 60_000,
    });
    await expect(uploadRow(page, `${pack}/外层/浅.txt`)).toContainText("完成");
    const deepest = await listEntries(page, the().projectId, `${pack}/外层/中层/内层`);
    expect(deepest.map((entry) => entry.name)).toEqual(["最深.txt"]);
    expect(await readDoc(page, the().projectId, `${pack}/外层/中层/内层/最深.txt`)).toEqual(
      Buffer.from("最深一层"),
    );
    const outer = await listEntries(page, the().projectId, `${pack}/外层`);
    expect(outer.map((entry) => entry.name)).toEqual(["中层", "浅.txt"]);
    const top = await listEntries(page, the().projectId, pack);
    expect(top.map((entry) => entry.name)).toEqual(["外层"]);
    // 条目区里也看得到这个文件夹（收口后作废了查询，规格 PD-55）。
    await expect(entryRow(page, pack)).toBeVisible();
    clean();
  });

  test("5 拖一个同名、内容不同的文件：三个选择；没点之前原文件一个字节没变；保留两者、覆盖、跳过", async ({
    page,
  }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await openDocs(page, the().projectId);
    const original = Buffer.from("旧内容旧内容旧内容旧内容");

    await dropFiles(panel(page), [{ name: "报.txt", content: "新内容甲" }]);
    const row = uploadRow(page, "报.txt").last();
    await expect(row).toContainText("已存在");
    await expect(row.getByRole("button", { name: "覆盖" })).toBeVisible();
    await expect(row.getByRole("button", { name: "保留两者" })).toBeVisible();
    await expect(row.getByRole("button", { name: "跳过" })).toBeVisible();
    expect(await readDoc(page, the().projectId, "报.txt")).toEqual(original);

    // 保留两者：多出一个「 (1)」的文件，原文件不动。
    await row.getByRole("button", { name: "保留两者" }).click();
    await expect(uploadRow(page, "报 (1).txt")).toContainText("完成", { timeout: 30_000 });
    expect(await readDoc(page, the().projectId, "报 (1).txt")).toEqual(Buffer.from("新内容甲"));
    expect(await readDoc(page, the().projectId, "报.txt")).toEqual(original);
    // 一个文件收口之后 2 秒内条目区出现它（规格 PD-55）：按 2 秒卡，不用缺省的 5 秒。
    await expect(entryRow(page, "报 (1).txt")).toBeVisible({ timeout: 2_000 });

    // 覆盖：盘上是纯的新内容（旧的 36 字节一个不剩）。
    await dropFiles(panel(page), [{ name: "报.txt", content: "新" }]);
    await uploadRow(page, "报.txt").last().getByRole("button", { name: "覆盖" }).click();
    await expect(uploadRow(page, "报.txt").last()).toContainText("完成", { timeout: 30_000 });
    expect(await readDoc(page, the().projectId, "报.txt")).toEqual(Buffer.from("新"));

    // 跳过：什么都没传。
    await dropFiles(panel(page), [{ name: "报.txt", content: "再新一些" }]);
    await uploadRow(page, "报.txt").last().getByRole("button", { name: "跳过" }).click();
    await expect(uploadRow(page, "报.txt").last()).toContainText("已存在，跳过");
    expect(await readDoc(page, the().projectId, "报.txt")).toEqual(Buffer.from("新"));
    // 待选的多于一行时清单顶上有「全部…」（规格 PD-52）：那一段在 project-docs-extra.ts 的 allSkipRound。
    await allSkipRound(page);
    clean();
  });

  test("6 拖一个 20 MiB 的文件，第二片扣住不发，关掉页面；重新打开再拖：从盘上的字节数接着传，传完逐字节相同", async ({
    page,
    context,
  }) => {
    test.setTimeout(180_000);
    await signIn(page);
    await openDocs(page, the().projectId);
    await resumeAfterClosing(page, context, the().projectId);
  });

  test("7 删除一个文件夹：第一下出现确认、8 秒内不点就复原；第二下才删，上层空了的文件夹一并没了", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    const clean = watchForMistakes(page);
    await signIn(page);
    await openDocs(page, the().projectId);
    await entryRow(page, "外").getByText("外", { exact: true }).click();
    const row = entryRow(page, "内");
    await expect(row).toBeVisible();
    const remove = row.getByRole("button", { name: "删除", exact: true });
    await remove.click();
    await expect(row.getByRole("button", { name: "再点一次删除" })).toBeVisible();
    await expect(row).toContainText("删除这个文件夹和里面的全部内容，不能恢复");
    // 8 秒内不点第二下：按钮复原、后果那一句收走、文件夹还在。
    await expect(remove).toBeVisible({ timeout: 12_000 });
    await expect(row).not.toContainText("再点一次");
    expect((await listEntries(page, the().projectId, "外")).map((entry) => entry.name)).toEqual([
      "内",
    ]);
    await remove.click();
    await row.getByRole("button", { name: "再点一次删除" }).click();
    await expect(row).toHaveCount(0);
    await expect(
      page.getByRole("status").filter({ hasText: "已删除文件夹：1 个文件，4 B" }),
    ).toBeVisible();
    // 外层空了，服务器一路清到文档根：页面如实说这个文件夹已经不在了，回文档根后它确实没了。
    await expect(page.getByText("这个文件夹已经不在了")).toBeVisible();
    await page.getByRole("button", { name: "回文档根" }).click();
    await expect(entryRow(page, "外")).toHaveCount(0);
    await expect(treeNav(page).getByRole("button", { name: "外", exact: true })).toHaveCount(0);
    clean();
  });

  test("8 下载一个中文名的文件：保存下来的名字是对的", async ({ page }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await openDocs(page, the().projectId);
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      entryRow(page, "中文名的文件.txt")
        .getByRole("link", { name: "下载 中文名的文件.txt" })
        .click(),
    ]);
    expect(download.suggestedFilename()).toBe("中文名的文件.txt");
    clean();
  });

  test("9 搜索一个词：名字带它的文件和文件夹都在；清除搜索回到目录", async ({ page }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await openDocs(page, the().projectId);
    await page.getByPlaceholder("按文件名搜索").fill("孤");
    await expect(searchList(page)).toBeVisible();
    await expect(entryRow(page, "孤.txt", searchList(page))).toBeVisible();
    await expect(entryRow(page, "孤儿", searchList(page))).toBeVisible();
    await expect(entryRow(page, "孤子.txt", searchList(page))).toBeVisible();
    await expect(entryRow(page, "别的.txt", searchList(page))).toHaveCount(0);
    await expect(entryList(page)).toHaveCount(0);
    await page.getByRole("button", { name: "清除搜索" }).click();
    await expect(searchList(page)).toHaveCount(0);
    await expect(entryRow(page, "别的.txt")).toBeVisible();
    clean();
  });

  test("10 打开会话页和服务器页：工程最新提交没变，没有新的发布", async ({ page }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    const head = await headCommit(page, the().projectId);
    await page.goto(`/sessions/${the().projectId}`);
    await expect(page.getByRole("heading", { name: the().displayName })).toBeVisible({
      timeout: 15_000,
    });
    await page.goto("/servers");
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible({ timeout: 15_000 });
    expect(await headCommit(page, the().projectId)).toBe(head);
    expect(await releasesOf(page, the().projectId)).toEqual([]);
    clean();
  });

  test("11「回工程详情」回得到；没有对话框时按 Esc 也回；对话框里的关闭钮点得到，Esc 也能关", async ({
    page,
  }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await openDocs(page, the().projectId);
    await page.getByRole("link", { name: "回工程详情" }).click();
    await page.waitForURL((url) => url.pathname === detailUrl(the().projectId));
    await expect(detailHeading(page, the().displayName)).toBeVisible();
    // 工程详情抬头的「文档」入口回得来。
    await page.getByRole("link", { name: "文档", exact: true }).click();
    await expect(panel(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await page.waitForURL((url) => url.pathname === detailUrl(the().projectId));
    await openDocs(page, the().projectId);
    const edit = entryRow(page, "已有的说明.txt").getByRole("button", {
      name: "编辑 已有的说明.txt",
    });
    await edit.click();
    const dialog = textDialog(page, "已有的说明.txt");
    await expect(dialog).toBeVisible();
    // 盘上的换行原样（\r\n）。多行框把换行归一成 LF（2026-12-03 用 Chromium 实测），不改一个字时「保存」点不动。
    expect(await readDoc(page, the().projectId, "已有的说明.txt")).toEqual(
      Buffer.from("服务器上早就有的说明\r\n第二行\r\n"),
    );
    await expect(dialog.getByLabel("内容")).toHaveValue("服务器上早就有的说明\n第二行\n");
    await expect(dialog.getByRole("button", { name: "保存" })).toBeDisabled();
    // 改了再保存：写回的仍是 CRLF（规格 PD-35 换行原样）。
    await dialog.getByLabel("内容").fill("服务器上早就有的说明\n第二行\n第三行\n");
    await dialog.getByRole("button", { name: "保存" }).click();
    await expect(dialog).toBeHidden();
    expect(await readDoc(page, the().projectId, "已有的说明.txt")).toEqual(
      Buffer.from("服务器上早就有的说明\r\n第二行\r\n第三行\r\n"),
    );
    // BOM 也原样（设计 10 裁决 4）：那一段在 project-docs-extra.ts 的 bomStaysOnSave。
    await bomStaysOnSave(page);
    expect(new URL(page.url()).pathname).toBe(docsUrl(the().projectId));
    // 对话框里的关闭钮点得到：关了，页面还在文档页。
    await edit.click();
    await expect(textDialog(page, "已有的说明.txt")).toBeVisible();
    await textDialog(page, "已有的说明.txt").getByRole("button", { name: "关闭" }).first().click();
    await expect(textDialog(page, "已有的说明.txt")).toBeHidden();
    expect(new URL(page.url()).pathname).toBe(docsUrl(the().projectId));
    // Esc 也能关：只关对话框，页面还在文档页。
    await edit.click();
    await expect(textDialog(page, "已有的说明.txt")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(textDialog(page, "已有的说明.txt")).toBeHidden();
    expect(new URL(page.url()).pathname).toBe(docsUrl(the().projectId));
    clean();
  });

  test("12 另一个看不见这个工程的账号登录，直接敲地址：404 那张卡", async ({
    baseURL,
    browser,
  }) => {
    if (baseURL === undefined) throw new Error("playwright 配置没给页面的地址");
    const otherContext = await browser.newContext({ baseURL });
    const otherPage = await otherContext.newPage();
    const cleanOther = watchForMistakes(otherPage);
    await signIn(otherPage, the().outsider);
    await otherPage.goto(docsUrl(the().projectId));
    await expect(otherPage.getByText("这个工程不存在，或者你看不到它。")).toBeVisible({
      timeout: 15_000,
    });
    await expect(otherPage.getByRole("region", { name: "工程文档" })).toHaveCount(0);
    cleanOther();
    await otherContext.close();
  });
});

// 十二步之外的一条（任务卡验收第 9 条）：自己建一个工程，窄窗口下走一遍并截图（截图只在设了 E2E_SHOTS_DIR 时落盘）。
test("窄窗口（768 以下）：树收进开关、条目折成一列；宽窗口树固定在左边", async ({ page }) => {
  const clean = watchForMistakes(page);
  await signIn(page);
  await narrowCase(page, stamp);
  clean();
});

// 十二步之外的又一条（设计 10「落点」：工程目录还没建出来时列目录回 404，页面按空态处理）。
test("还没有文档的工程：打开文档页是空态不是报错；新建文件夹后树和条目区立刻出现它", async ({
  page,
}) => {
  const clean = watchForMistakes(page);
  await signIn(page);
  await freshProjectCase(page, stamp);
  clean();
});

// 十二步之外的又一条：移动和复制、拖进左边的文件夹、放到树的文件夹身上、不是 UTF-8 的文本——十二步没有走到，这里补上。
test("移动与复制（选目标文件夹）、拖进左边的文件夹、不是 UTF-8 的文本：各走一遍", async ({
  page,
}) => {
  const clean = watchForMistakes(page);
  await signIn(page);
  await moveCopyDragCase(page, stamp);
  clean();
});
