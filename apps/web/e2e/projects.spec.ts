// The projects pages the way a colleague uses them (spec P-38): sign in, create one, open its
// detail, rename it, see a duplicate slug refused, and an outsider sees an empty list.
// 2026-12-02 (T-0079, spec P-48/P-49): deleting one — the two-step confirmation that wants the slug,
// the way back to the list with "已删除 <短名>", the slug reusable, a running session blocking it, and
// a colleague who can see the project but cannot delete it.
import { expect, test, type Page } from "@playwright/test";
import { ACCOUNTS } from "./accounts.ts";
import { signIn } from "./sign-in.ts";
import { openSessionsPage, send } from "./sessions-kit.ts";
import { watchForMistakes } from "./watch.ts";

const rows = (page: Page) => page.getByRole("list", { name: "工程清单" }).locator("li");
const createButton = (page: Page) => page.getByRole("button", { name: "新建工程" }).first();
const navProjects = (page: Page) => page.getByRole("link", { name: "工程", exact: true });

/** The list rows are links to the detail; this is the row of the project created in this file. */
const createdRow = (page: Page) => rows(page).first();

/**
 * The same row found by its slug, for the tests that come back to the list later. 2026-11-30: they
 * used to take the first row, but spec files run in parallel and people.spec.ts creates a project of
 * its own; created after this one, it sorted first and "改显示名" opened that one instead (twice in
 * whole-suite runs on one machine). The slug is unique, so this is the row whatever else was created.
 */
const ownRow = (page: Page) => rows(page).filter({ hasText: slug });

// The whole suite starts from an empty database, but spec files run in parallel: the stamp keeps
// the slug unique even if a leftover database from an earlier run is still around (run.ts warns
// and carries on when it cannot clear it).
const slug = `e2e-proj-${Date.now().toString(36)}`;
const displayName = "演示工程";
/** 这个工程的编号：删除那条走查删它之前问接口要来（走查后面直接打开它的地址，验「不存在」）。 */
let deletedId = "";

// These tests build on each other (create, then look at, then rename). fullyParallel would run
// them at once, so they are pinned to run in order inside one worker.
test.describe.serial("工程页", () => {
  test("新建工程：清单第一行就是它", async ({ page }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await page.goto("/projects");
    await expect(page.getByRole("heading", { level: 1, name: "工程" })).toBeVisible({
      timeout: 15_000,
    });

    await createButton(page).click();
    const dialog = page.getByRole("dialog", { name: "新建工程" });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel("短名", { exact: true }).fill(slug);
    await dialog.getByLabel("显示名", { exact: true }).fill(displayName);
    // 新建要跑几条 git（实测中位数 300–400 毫秒，机器忙时更高），等够再下结论。
    await dialog.getByRole("button", { name: "创建" }).click();
    await expect(dialog).toBeHidden({ timeout: 30_000 });

    // 成功后清单立刻有它：第一行是显示名和短名，带一个像日期的创建时间。
    const row = createdRow(page);
    await expect(row).toContainText(displayName);
    await expect(row).toContainText(slug);
    await expect(row).toContainText(/\d{4}-\d{2}-\d{2}/);
    clean();
  });

  test("详情页看得到最新提交的编号和标题", async ({ page }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await page.goto("/projects");
    await ownRow(page).click();

    await expect(page.getByRole("heading", { level: 1, name: displayName })).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.locator('dt:has-text("短名") + dd code')).toHaveText(slug);
    // 编号只显示前八位，悬停给全的：全号在里层 span 的 title 上。
    const commit = page.locator('dt:has-text("编号") + dd code span');
    await expect(commit).toHaveText(/^[0-9a-f]{8}$/);
    expect(await commit.getAttribute("title")).toHaveLength(40);
    // 初始提交的标题非空，写的是平台建仓时留的那句话。
    const subject = page.locator('dt:has-text("标题") + dd');
    await expect(subject).not.toBeEmpty();
    clean();
  });

  test("改显示名：详情和清单跟着变；清空后回落成短名", async ({ page }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await page.goto("/projects");
    await ownRow(page).click();
    await expect(page.getByRole("heading", { level: 1, name: displayName })).toBeVisible({
      timeout: 15_000,
    });

    const rename = async (next: string): Promise<void> => {
      await page.getByRole("button", { name: "改显示名" }).click();
      const dialog = page.getByRole("dialog", { name: "改显示名" });
      await expect(dialog).toBeVisible();
      await dialog.getByLabel("显示名", { exact: true }).fill(next);
      await dialog.getByRole("button", { name: "保存" }).click();
      await expect(dialog).toBeHidden({ timeout: 15_000 });
    };

    await rename("改名工程");
    // 详情的标题跟着变，侧栏走回清单，清单里也是新名。
    await expect(page.getByRole("heading", { level: 1, name: "改名工程" })).toBeVisible();
    await navProjects(page).click();
    await expect(page.getByRole("heading", { level: 1, name: "工程" })).toBeVisible();
    await expect(ownRow(page)).toContainText("改名工程");

    // 清空就是清除：回落成短名。
    await ownRow(page).click();
    await rename("");
    await expect(page.getByRole("heading", { level: 1, name: slug })).toBeVisible();
    await navProjects(page).click();
    await expect(ownRow(page)).toContainText(slug);
    clean();
  });

  test("重名：原因常显在对话框里，清单不多一行", async ({ page }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await page.goto("/projects");
    await expect(rows(page).first()).toBeVisible({ timeout: 15_000 });
    const before = await rows(page).count();

    await createButton(page).click();
    const dialog = page.getByRole("dialog", { name: "新建工程" });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel("短名", { exact: true }).fill(slug);
    await dialog.getByLabel("显示名", { exact: true }).fill("重复的工程");
    // 回车就能提交（任务书：回车能提交）；这条顺带盖住重名的往返。
    await dialog.getByLabel("短名", { exact: true }).press("Enter");
    // 原因常显在对话框里：挨着短名那个字段，不弹浏览器原生对话框。
    await expect(dialog.getByText("短名已被占用")).toBeVisible({ timeout: 30_000 });
    await expect(dialog).toBeVisible();
    expect(await rows(page).count()).toBe(before);
    await dialog.getByRole("button", { name: "取消" }).click();
    await expect(dialog).toBeHidden();
    clean();
  });

  test("删除工程：短名输错删不掉、取消不留痕、输对了回清单看到「已删除」", async ({ page }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await page.goto("/projects");
    await ownRow(page).click();
    await expect(page.getByRole("heading", { level: 1, name: slug })).toBeVisible({
      timeout: 15_000,
    });

    // 入口在页面最底下，单独一块（规格 P-48）。
    const entry = page.getByRole("button", { name: "删除工程", exact: true });
    await entry.scrollIntoViewIfNeeded();
    await entry.click();
    const dialog = page.getByRole("dialog", { name: "删除工程" });
    await expect(dialog).toBeVisible();
    // 一打开焦点就在短名输入框上，输入框是空的，「删除」点不动。
    const remove = dialog.getByRole("button", { name: "删除", exact: true });
    await expect(dialog.getByLabel("短名", { exact: true })).toBeFocused();
    await expect(remove).toBeDisabled();

    // 输错了点不动；输对了才点得动（规格 P-49 第 1 步）。
    await dialog.getByLabel("短名", { exact: true }).fill(`${slug}-wrong`);
    await expect(remove).toBeDisabled();
    await dialog.getByLabel("短名", { exact: true }).fill(slug);
    await expect(remove).toBeEnabled();

    // 取消不留痕：对话框没了，工程还在清单里。
    await dialog.getByRole("button", { name: "取消" }).click();
    await expect(dialog).toBeHidden();
    await navProjects(page).click();
    await expect(ownRow(page)).toBeVisible();

    // 输对短名删成（规格 P-49 第 2 步）：回到工程清单，看得到「已删除 <短名>」，清单里没有它。
    // 先记下它的编号：走查后面直接打开它的地址，验「不存在」。
    const listed = await page.request.get("/api/v1/projects");
    expect(listed.status()).toBe(200);
    deletedId =
      ((await listed.json()) as { projects: { slug: string; id: string }[] }).projects.find(
        (project) => project.slug === slug,
      )?.id ?? "";
    expect(deletedId).not.toBe("");
    await ownRow(page).click();
    await expect(page.getByRole("heading", { level: 1, name: slug })).toBeVisible({
      timeout: 15_000,
    });
    await entry.scrollIntoViewIfNeeded();
    await entry.click();
    await expect(dialog).toBeVisible();
    await dialog.getByLabel("短名", { exact: true }).fill(slug);
    await remove.click();
    await page.waitForURL((url) => url.pathname === "/projects", { timeout: 30_000 });
    await expect(page.getByRole("status").filter({ hasText: `已删除 ${slug}` })).toBeVisible();
    await expect(ownRow(page)).toHaveCount(0);
    // 直接打开它的地址是「这个工程不存在，或者你看不到它」（规格 P-46、P-49）。
    await page.goto(`/projects/${deletedId}`);
    await expect(page.getByText("这个工程不存在，或者你看不到它。")).toBeVisible({
      timeout: 15_000,
    });
    // 刷新后那句「已删除」不残留：它只跟着那一次跳转走。
    await page.goto("/projects");
    await expect(page.getByRole("status").filter({ hasText: "已删除" })).toHaveCount(0);
    clean();
  });

  test("同一个短名可以再建一个（规格 P-45、P-49 第 3 步）", async ({ page }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await page.goto("/projects");
    await createButton(page).click();
    const dialog = page.getByRole("dialog", { name: "新建工程" });
    await dialog.getByLabel("短名", { exact: true }).fill(slug);
    await dialog.getByLabel("显示名", { exact: true }).fill("重建的工程");
    await dialog.getByRole("button", { name: "创建" }).click();
    await expect(dialog).toBeHidden({ timeout: 30_000 });
    await expect(ownRow(page)).toContainText("重建的工程");
    clean();
  });
});

test("有在跑会话的工程删不了：原因逐条常显，对话框还开着，工程还在；停掉会话再删就成了", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const clean = watchForMistakes(page);
  await signIn(page);
  // 造一个有自己的在跑聊天位的工程（真接口建工程；打开会话页、发一句话把主会话拉起来，sessions-kit）。
  const busySlug = `e2e-busy-${Date.now().toString(36)}`;
  const busyName = "在跑的工程";
  const made = await page.request.post("/api/v1/projects", {
    data: { slug: busySlug, displayName: busyName },
  });
  expect(made.status()).toBe(201);
  const busyId = ((await made.json()) as { project: { id: string } }).project.id;
  await openSessionsPage(page, busyName);
  // 会话页一打开主会话是「没起」的：发第一句话才拉起（A-23，sessions-kit 的 send）。
  // 主会话起来了才算在跑：清单里那一段有「停止会话」。
  await send(page, "让主会话跑起来的一句话");
  await expect(page.getByRole("button", { name: "停止会话" })).toBeVisible({ timeout: 30_000 });

  // 去删：对话框里逐条看得到原因和去哪儿处理，对话框还开着，工程还在（规格 P-49 第 4 步）。
  await page.goto(`/projects/${busyId}`);
  await expect(page.getByRole("heading", { level: 1, name: busyName })).toBeVisible({
    timeout: 15_000,
  });
  const entry = page.getByRole("button", { name: "删除工程", exact: true });
  await entry.scrollIntoViewIfNeeded();
  await entry.click();
  const dialog = page.getByRole("dialog", { name: "删除工程" });
  await dialog.getByLabel("短名", { exact: true }).fill(busySlug);
  await dialog.getByRole("button", { name: "删除", exact: true }).click();
  // 原因逐条常显：是什么、去哪儿处理；对话框不关；输入留着。
  await expect(dialog.getByRole("alert")).toContainText("有会话的助手还在运行", {
    timeout: 30_000,
  });
  await expect(dialog.getByRole("alert")).toContainText("会话页");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("短名", { exact: true })).toHaveValue(busySlug);
  await dialog.getByRole("button", { name: "取消" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("heading", { level: 1, name: busyName })).toBeVisible();

  // 停掉会话再删：成了（两步确认的停止，A-72）。
  await openSessionsPage(page, busyName);
  await page.getByRole("button", { name: "停止会话" }).click();
  await page.getByRole("button", { name: "再点一次确认" }).click();
  await expect(page.getByRole("button", { name: "启动" })).toBeVisible({ timeout: 15_000 });
  await page.goto(`/projects/${busyId}`);
  await expect(page.getByRole("heading", { level: 1, name: busyName })).toBeVisible({
    timeout: 15_000,
  });
  await entry.scrollIntoViewIfNeeded();
  await entry.click();
  await dialog.getByLabel("短名", { exact: true }).fill(busySlug);
  await dialog.getByRole("button", { name: "删除", exact: true }).click();
  await page.waitForURL((url) => url.pathname === "/projects", { timeout: 30_000 });
  await expect(page.getByRole("status").filter({ hasText: `已删除 ${busySlug}` })).toBeVisible();
  clean();
});

test("看得见但不是创建人的账号打开详情：没有「删除工程」（规格 P-39、P-49 第 5 步）", async ({
  page,
  browser,
}) => {
  const clean = watchForMistakes(page);
  await signIn(page);
  // 甲建一个工程，放进一个组，再把乙加进去（建组加成员的小抄在 groups.spec.ts）：乙看得见、删不了。
  const suffix = Date.now().toString(36);
  const sharedSlug = `e2e-shared-${suffix}`;
  const madeProject = await page.request.post("/api/v1/projects", {
    data: { slug: sharedSlug, displayName: "组内共享工程" },
  });
  expect(madeProject.status()).toBe(201);
  const projectId = ((await madeProject.json()) as { project: { id: string } }).project.id;
  // 乙用一个只属于这条用例的账号（真接口建），不用公共的「另一个账号」：整套端到端是并行跑的，
  // 把他拉进组，「他什么都看不见」的那两条用例（本文件末尾那条、sessions.spec 的总览那条）只要排在这条后面就红
  // （2026-12-02 持续集成第 86 轮实弹：本机单跑这一个文件恰好顺序在前，是绿的）。
  const memberName = `e2e_del_member_${suffix}`;
  const memberPassword = "member-password-1";
  const madeMember = await page.request.post("/api/v1/users", {
    data: { username: memberName, password: memberPassword },
  });
  expect(madeMember.status()).toBe(201);
  const otherId = ((await madeMember.json()) as { account: { id: string } }).account.id;
  const madeGroup = await page.request.post("/api/v1/groups", {
    data: { name: `删除走查组${suffix}`, memberIds: [otherId] },
  });
  expect(madeGroup.status()).toBe(201);
  const groupId = ((await madeGroup.json()) as { group: { id: string } }).group.id;
  const handedOver = await page.request.put(`/api/v1/groups/${groupId}/projects`, {
    data: { projectIds: [projectId] },
  });
  expect(handedOver.status()).toBe(200);

  const base = new URL(page.url()).origin;
  const otherContext = await browser.newContext({ baseURL: base });
  const otherPage = await otherContext.newPage();
  const cleanOther = watchForMistakes(otherPage);
  await signIn(otherPage, { username: memberName, password: memberPassword });
  await otherPage.goto(`/projects/${projectId}`);
  await expect(otherPage.getByRole("heading", { level: 1, name: "组内共享工程" })).toBeVisible({
    timeout: 15_000,
  });
  // 乙看得见这个工程，但没有「删除工程」，也没有「改显示名」（两个入口是同一个判断）。
  await expect(otherPage.getByRole("button", { name: "删除工程", exact: true })).toHaveCount(0);
  await expect(otherPage.getByRole("button", { name: "改显示名" })).toHaveCount(0);
  // 乙直接调接口也是 403：入口只是不画，闸在接口上。
  const forced = await otherPage.request.delete(`/api/v1/projects/${projectId}`);
  expect(forced.status()).toBe(403);
  cleanOther();
  await otherContext.close();
  clean();
});

test("另一个非管理员账号登录后清单是空的", async ({ page }) => {
  const clean = watchForMistakes(page);
  await signIn(page, ACCOUNTS.other);
  await page.goto("/projects");
  // 他没建过工程，也不在能看见这些工程的组里：一句引导，不是一张空表。
  await expect(page.getByText("还没有工程。新建第一个。")).toBeVisible({ timeout: 15_000 });
  await expect(rows(page)).toHaveCount(0);
  clean();
});
