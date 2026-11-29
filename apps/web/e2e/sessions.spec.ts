// The sessions pages the way a colleague uses them (spec A-74, the whole walkthrough): open a
// project, the main session is ready; send a word, the fake assistant answers; send an image,
// only its name shows; paste a credential, it comes back redacted with a standing note; stop the
// session and send again, it starts itself; open a sandbox, let some work land in it, merge with
// two clicks, the project detail shows the merge commit and the sandbox leaves the active set;
// discard another sandbox with two clicks, it is gone; an outsider gets neither the row nor the
// page. And not once a native dialog.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { ACCOUNTS } from "./accounts.ts";
import { signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

// The suite starts from an empty database, but spec files run in parallel: the stamp keeps the
// slug unique even if a leftover database from an earlier run is still around.
const slug = `e2e-sess-${Date.now().toString(36)}`;
const displayName = "会话演示工程";

// Sandbox task names for this run; they live only inside this project.
const MERGE_TASK = "echo-work";
const DISCARD_TASK = "drop-box";
const DIRTY_TASK = "dirty-box";

let projectId = "";

const sessionsNav = (page: Page) => page.getByRole("link", { name: "会话", exact: true });
const flow = (page: Page) => page.locator('[aria-label="消息流"]');
const messageInput = (page: Page) => page.getByLabel("消息", { exact: true });
const sendButton = (page: Page) => page.getByRole("button", { name: "发送", exact: true });
const sandboxPanel = (page: Page) => page.getByRole("region", { name: "沙盒面板" });
const sessionList = (page: Page) => page.getByRole("list", { name: "会话清单" });

async function send(page: Page, text: string): Promise<void> {
  await messageInput(page).fill(text);
  await sendButton(page).click();
}

/** 把测试做的活落进沙盒工作树：写一个文件、以测试身份提交一笔（平台的提交身份只在平台跑的 git 上）。 */
function commitIn(dir: string, message: string): void {
  writeFileSync(join(dir, `change-${Date.now()}.txt`), `${message}\n`, "utf8");
  const identity = ["-c", "user.name=nexus-e2e", "-c", "user.email=e2e@nexus.local"];
  execFileSync("git", ["-C", dir, ...identity, "add", "-A"], { stdio: "pipe" });
  execFileSync("git", ["-C", dir, ...identity, "commit", "-m", message], { stdio: "pipe" });
}

/** API 的数据目录（run.ts 给后端的 E2E_DATA_DIR）：页面该不该出现服务器路径，拿它对照（A-74）。 */
const dataDir = process.env.E2E_DATA_DIR ?? join(tmpdir(), "nexus-e2e");

/** 沙盒工作树在数据目录下的位置（config.ts：PROJECTS_ROOT 缺省是 DATA_DIR/projects）。 */
function sandboxDir(task: string): string {
  return join(dataDir, "projects", ".sandboxes", projectId, task);
}

async function openSessionsPage(page: Page): Promise<void> {
  await page.goto("/sessions");
  await sessionsNav(page).waitFor();
  await page.getByRole("link", { name: displayName }).first().click();
  await page.waitForURL(/\/sessions\/[0-9a-f-]{36}/);
  const found = /\/sessions\/([0-9a-f-]{36})/.exec(page.url());
  const id = found?.[1];
  if (id === undefined) throw new Error("会话页的地址里没有工程编号");
  projectId = id;
  await expect(page.getByRole("heading", { name: displayName })).toBeVisible({ timeout: 15_000 });
}

/** 开一个沙盒并等到它的卡出现在面板里；卡要按任务名点，面板里可能同时有别的沙盒。 */
async function createSandbox(page: Page, task: string): Promise<void> {
  await sandboxPanel(page).getByLabel("任务名").fill(task);
  await sandboxPanel(page).getByRole("button", { name: "开沙盒" }).click();
  await expect(cardOf(page, task)).toBeVisible({ timeout: 30_000 });
}

/** 沙盒面板里某个任务的卡（不管它在役还是已合入）。 */
function cardOf(page: Page, task: string) {
  return sandboxPanel(page).locator("li").filter({ hasText: task });
}

test.describe.serial("会话页与总览", () => {
  // These tests build on each other (create the project, then talk in it, then sandbox in it).
  // fullyParallel would run them at once, so they are pinned to one worker, in order.

  test("总览拉取失败如实说，不冒充「还没有」（A-71）", async ({ page }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await page.route(/\/api\/v1\/overview/, (route) => route.abort());
    await page.goto("/sessions");
    await expect(page.getByText("拉取失败")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("还没有看得见的工程。")).toBeHidden();
    clean();
  });

  test("打开工程：主会话已在、显示已就绪（A-73）", async ({ page }, testInfo) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    // 先建一个自己的工程（工程页的同一套对话框）。重试时上一次的工程还在库里（Playwright
    // 的重试不重置后端数据，2026-11-29 CI 实弹：第二次建撞短名，总览里两个同名链接），
    // 所以先找有没有，有就复用。
    await page.goto("/projects");
    const createButton = page.getByRole("button", { name: "新建工程" }).first();
    const alreadyThere = (await page.getByText(slug, { exact: true }).count()) > 0;
    if (!alreadyThere) {
      await createButton.click();
      const dialog = page.getByRole("dialog", { name: "新建工程" });
      await dialog.getByLabel("短名", { exact: true }).fill(slug);
      await dialog.getByLabel("显示名", { exact: true }).fill(displayName);
      await dialog.getByRole("button", { name: "创建" }).click();
      await expect(dialog).toBeHidden({ timeout: 30_000 });
    } else {
      testInfo.annotations.push({ type: "retry", description: "复用上一次留下的工程" });
    }

    // 侧栏的「会话」进总览，总览里点工程进行话页。
    await sessionsNav(page).click();
    await expect(page.getByRole("heading", { name: "会话", level: 1 })).toBeVisible();
    await openSessionsPage(page);

    // 主会话自动建出来并选中：就绪的会话不显示「连接中」（A-73）。
    await expect(page.getByText("已就绪，发第一条消息开始。")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("连接中")).toHaveCount(0);
    clean();
  });

  test("发一句话：自己的话立刻在，假助手的回话跟着到（A-71 发送即见）", async ({ page }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await openSessionsPage(page);
    await send(page, "第一句话，请回话");
    // 201 带回的直接画：自己的话不等任何人。
    await expect(flow(page).getByText("第一句话，请回话")).toBeVisible({ timeout: 15_000 });
    // 假助手把原话送回来（echo 模式），流式推到页面上。
    await expect(flow(page).getByText("第一句话，请回话")).toHaveCount(2, { timeout: 30_000 });
    clean();
  });

  test("带一张图：页面有名字和大小，没有服务器路径（A-74）", async ({ page }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await openSessionsPage(page);
    // 一枚一像素的 PNG。
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    );
    await page.getByLabel("选附件").setInputFiles({
      name: "截图.png",
      mimeType: "image/png",
      buffer: png,
    });
    await expect(page.getByText("截图.png")).toBeVisible();
    await send(page, "这张图你看一下");
    const stream = flow(page);
    // 假助手会把这句话原样回声，流里迟早有两个同样的 <p>；只认用户那一条（第一个）。
    // 慢 runner 上回声先到，精确匹配到两个元素就 strict 冲突（2026-11-29 CI 实弹）。
    await expect(stream.getByText("这张图你看一下", { exact: true }).first()).toBeVisible({
      timeout: 15_000,
    });
    await expect(stream.getByText("截图.png").first()).toBeVisible();
    await expect(stream.getByText(`${png.length} B`)).toBeVisible();
    // 附件只有名字和大小；投给代理的命令带的是结构化字段（2026-11-29 审查 D-01 修订，不再把
    // 服务器路径写进正文），假助手把收到的附件只回名字——所以整页（助手条目在内）都该干净：
    // 没有 DATA_DIR 的值，也没有任何盘符路径（A-74、A-06 的红线按整页钉）。
    await expect(stream.getByText("收到 1 个附件：截图.png", { exact: true })).toBeVisible({
      timeout: 30_000,
    });
    const pageText = await page.innerText("body");
    expect(pageText, "页面上出现了数据目录的路径").not.toContain(dataDir);
    expect(pageText, "页面上出现了数据目录的路径（正斜杠形）").not.toContain(
      dataDir.split("\\").join("/"),
    );
    expect(pageText, "页面上出现了盘符路径").not.toMatch(/[A-Z]:\\/);
    expect(pageText).not.toContain("attachments");
    clean();
  });

  test("贴一句带凭据样式的话：看到脱敏版和常显的提示（A-71）", async ({ page }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await openSessionsPage(page);
    const secret = "ghp_0123456789abcdefghijklmn";
    await send(page, `配置里的令牌 ${secret} 帮我看看`);
    const stream = flow(page);
    // 画的是脱敏版：原令牌不出现在页面上的任何地方。
    await expect(stream.getByText(`[REDACTED:github-token]`).first()).toBeVisible({
      timeout: 15_000,
    });
    expect(await stream.innerText()).not.toContain(secret);
    // 提示常显：跟着这条消息，不消失。
    await expect(stream.getByText(/已自动脱敏 1 项/).first()).toBeVisible();
    clean();
  });

  test("停掉会话再发一句：会话自己起来、话送到了（A-23）", async ({ page }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await openSessionsPage(page);
    // 两步确认的停止（A-72）。
    await page.getByRole("button", { name: "停止会话" }).click();
    await page.getByRole("button", { name: "再点一次确认" }).click();
    await expect(page.getByRole("button", { name: "启动" })).toBeVisible({ timeout: 15_000 });
    // 停着的会话发消息：自动拉起，回话照常到。
    await send(page, "停了也要送到的一句");
    await expect(flow(page).getByText("停了也要送到的一句")).toHaveCount(2, { timeout: 30_000 });
    clean();
  });

  test("建沙盒→落一笔提交→两步合入→工程详情见合并提交→沙盒出列（A-74）", async ({ page }) => {
    test.setTimeout(120_000);
    const clean = watchForMistakes(page);
    await signIn(page);
    await openSessionsPage(page);

    await createSandbox(page, MERGE_TASK);
    // 给沙盒的会话捎一句话（会话拉起、假助手应答），然后让一笔活落进工作树。
    await sessionList(page)
      .getByRole("button", { name: new RegExp(MERGE_TASK) })
      .click();
    await send(page, "在沙盒里打个招呼");
    await expect(flow(page).getByText("在沙盒里打个招呼")).toHaveCount(2, { timeout: 30_000 });
    commitIn(sandboxDir(MERGE_TASK), "feat: 沙盒里的一笔活");

    // 状态是现场算的（A-48）：清单轮询过后，沙盒亮「可合入」。
    const card = cardOf(page, MERGE_TASK);
    await expect(card.getByText("可合入")).toBeVisible({ timeout: 20_000 });
    // 两步合入（A-72）。
    await card.getByRole("button", { name: "合入", exact: true }).click();
    await card.getByRole("button", { name: "再点一次合入" }).click();
    // 合入即收回：卡片挪进「已合入」，在役数归零（配额那行能看到）。
    await expect(card.getByText("已合入", { exact: true })).toBeVisible({
      timeout: 60_000,
    });
    await expect(sandboxPanel(page).getByText("在役 0 · 配额 2")).toBeVisible({ timeout: 30_000 });

    // 工程详情的最新提交就是那条合并提交。
    await page.goto(`/projects/${projectId}`);
    const subject = page.locator('dt:has-text("标题") + dd');
    await expect(subject).toContainText("合入任务沙盒", { timeout: 15_000 });
    await expect(subject).toContainText("sandbox(");
    clean();
  });

  test("不提交的沙盒：两步废弃，它消失（A-74）", async ({ page }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await openSessionsPage(page);
    await createSandbox(page, DISCARD_TASK);
    // 没有提交、没有改动：两下就废弃掉（A-57），不用强制。
    const card = cardOf(page, DISCARD_TASK);
    await card.getByRole("button", { name: "废弃", exact: true }).click();
    await card.getByRole("button", { name: "再点一次废弃" }).click();
    await expect(sandboxPanel(page).getByText(DISCARD_TASK)).toHaveCount(0, { timeout: 60_000 });
    await expect(sandboxPanel(page).getByText("在役 0 · 配额 2")).toBeVisible({ timeout: 30_000 });
    clean();
  });

  test("有未提交改动的沙盒：先被强制闸拦下，再强制废弃（A-58、A-72）", async ({ page }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await openSessionsPage(page);
    await createSandbox(page, DIRTY_TASK);
    // 工作树里落一个没收尾的文件：不带 force 的废弃要被拦（A-58）。
    writeFileSync(join(sandboxDir(DIRTY_TASK), "未收尾.txt"), "活还没干完", "utf8");
    const card = cardOf(page, DIRTY_TASK);
    await card.getByRole("button", { name: "废弃", exact: true }).click();
    await card.getByRole("button", { name: "再点一次废弃" }).click();
    await expect(card.getByText("沙盒里还有没收尾的活")).toBeVisible({
      timeout: 30_000,
    });
    await expect(card.getByText("没提交的改动")).toBeVisible();
    // 强制废弃也是两步。
    await card.getByRole("button", { name: "强制废弃", exact: true }).click();
    await card.getByRole("button", { name: "再点一次强制废弃" }).click();
    await expect(cardOf(page, DIRTY_TASK)).toHaveCount(0, { timeout: 60_000 });
    clean();
  });

  test("流断了：显「已切换轮询」的行内条，消息照常收发（A-74）", async ({ page }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    // 把实时流的路掐断：页面要如实说自己退到了轮询，且消息一条不少。
    await page.route(/\/api\/v1\/projects\/[^/]+\/sessions\/[^/]+\/stream/, (route) =>
      route.abort(),
    );
    await openSessionsPage(page);
    await expect(page.getByText("实时连接断开，已切换轮询")).toBeVisible({ timeout: 15_000 });
    await send(page, "断流也要送到");
    // 自己的话立刻在（发送不走流）；回话靠 2 秒一轮的轮询补上。
    await expect(flow(page).getByText("断流也要送到")).toHaveCount(2, { timeout: 30_000 });
    clean();
  });

  test("另一个看不见这个工程的账号：总览里没有它，直敲地址是 404（A-74）", async ({ page }) => {
    const clean = watchForMistakes(page);
    await signIn(page, ACCOUNTS.other);
    await page.goto("/sessions");
    await expect(page.getByText("还没有看得见的工程。")).toBeVisible({ timeout: 15_000 });
    await page.goto(`/sessions/${projectId}`);
    await expect(page.getByText("这个工程不存在，或者你看不到它。")).toBeVisible({
      timeout: 15_000,
    });
    clean();
  });
});
