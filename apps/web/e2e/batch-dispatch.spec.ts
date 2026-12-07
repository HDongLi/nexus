// Multi-project batch dispatch (/dev BatchDispatchSlot) end-to-end walkthrough (Phase 2A D3-FE,
// spec BD-12 & BD-13, 2026-12-07). Concurrency-safe: creates isolated timestamped projects and
// non-admin user; never touches ACCOUNTS.other, setFakeScript, or global waitSettled.
import { expect, test, type Locator, type Page } from "@playwright/test";
import { ACCOUNTS } from "./accounts.ts";
import { expectFitsHorizontally, recordRequests } from "./servers-kit.ts";
import { signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

const stamp = Date.now().toString(36);
const focusHeader = (page: Page): Locator => page.getByRole("region", { name: "选中工程抬头" });
const focusQueue = (page: Page): Locator => page.getByRole("region", { name: "聚焦任务队列" });
const batchDialog = (page: Page): Locator => page.getByRole("dialog", { name: "批量派单" });
const pickerList = (dialog: Locator): Locator =>
  dialog.getByRole("list", { name: "批量派单可选工程清单" });
const resultsList = (dialog: Locator): Locator =>
  dialog.getByRole("list", { name: "批量派单结果" });

interface CreatedProject {
  id: string;
  slug: string;
  displayName: string;
}

async function ensureProject(
  page: Page,
  slug: string,
  displayName: string,
): Promise<CreatedProject> {
  const created = await page.request.post("/api/v1/projects", {
    data: { slug, displayName, avatar: "" },
  });
  if (created.status() === 201) {
    return ((await created.json()) as { project: CreatedProject }).project;
  }
  const listed = await page.request.get("/api/v1/projects");
  expect(listed.status()).toBe(200);
  const found = ((await listed.json()) as { projects: CreatedProject[] }).projects.find(
    (item) => item.slug === slug,
  );
  if (found === undefined) throw new Error(`准备工程 ${slug} 失败`);
  return found;
}

async function expectDialogFitsHorizontally(page: Page): Promise<void> {
  await expectFitsHorizontally(page);
  const fits = await page.evaluate(() => {
    const dialog = document.querySelector("dialog[open]");
    if (!(dialog instanceof HTMLElement)) return false;
    const card = dialog.firstElementChild;
    return (
      dialog.scrollWidth <= dialog.clientWidth + 1 &&
      (!(card instanceof HTMLElement) || card.scrollWidth <= card.clientWidth + 1)
    );
  });
  expect(fits, "批量派单对话框在窄屏下不该横向溢出").toBe(true);
}

test.describe("多工程批量派单（/dev，BD-12..BD-13）", () => {
  test("预选当前工程、搜索多选、两步确认派单、缓存刷新、同判重键二次派单与直达队列核验 source", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const clean = watchForMistakes(page);
    const retry = String(test.info().retry);

    await signIn(page, ACCOUNTS.main);
    const alpha = await ensureProject(
      page,
      `bd-alpha-${stamp}-${retry}`,
      `批派甲 ${stamp}-${retry}`,
    );
    const beta = await ensureProject(page, `bd-beta-${stamp}-${retry}`, `批派乙 ${stamp}-${retry}`);

    await page.goto(`/dev?project=${alpha.id}`);
    await expect(page.getByRole("heading", { level: 1, name: "开发工作台" })).toBeVisible({
      timeout: 15_000,
    });
    await expect(focusHeader(page)).toContainText(alpha.displayName, { timeout: 15_000 });

    // 1. 打开批量派单对话框：自动预选当前聚焦工程 alpha、默认优先级 low、单工程单步提交（BD-12）。
    await page.getByRole("button", { name: "批量派单", exact: true }).click();
    const dialog = batchDialog(page);
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText("已选 1 / 20")).toBeVisible();
    await expect(dialog.getByLabel("优先级")).toHaveValue("low");
    await expect(
      dialog.getByRole("button", { name: "派发到 1 个工程", exact: true }),
    ).toBeVisible();

    await dialog.getByLabel("筛选目标工程").fill(alpha.slug);
    const alphaPickRow = pickerList(dialog).locator("li").filter({ hasText: alpha.slug });
    await expect(alphaPickRow.getByRole("button", { name: "已选" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    // 2. 搜索并加选第 2 个工程 beta：计数变 2/20，提交按钮切为两步确认（BD-12、BD-13）。
    await dialog.getByLabel("筛选目标工程").fill(beta.slug);
    await expect(pickerList(dialog).locator("li").filter({ hasText: alpha.slug })).toHaveCount(0);
    const betaPickRow = pickerList(dialog).locator("li").filter({ hasText: beta.slug });
    await betaPickRow.getByRole("button", { name: "选择", exact: true }).click();
    await expect(dialog.getByText("已选 2 / 20")).toBeVisible();
    await dialog.getByRole("button", { name: "清空工程搜索" }).click();

    // 3. 填任务说明（不带假助手暗号，保持在途以稳定验证判重）与可折叠判重键，执行两步防手滑确认。
    const taskText = `批量派单实测 ${stamp}-${retry}：核对构建配置`;
    const dedupeKey = `bd-dedupe-${stamp}-${retry}`;
    await dialog.getByLabel("任务说明").fill(taskText);
    await dialog.getByText("判重键（可省）", { exact: true }).click();
    await dialog.getByLabel("判重键", { exact: true }).fill(dedupeKey);

    const sent = recordRequests(page);
    await dialog.getByRole("button", { name: "派发到 2 个工程", exact: true }).click();
    const confirmBtn = dialog.getByRole("button", { name: /确认派发到 2 个工程/ });
    await expect(confirmBtn).toBeVisible();
    await expect(confirmBtn).toHaveAttribute("aria-pressed", "true");
    expect(
      sent.some((req) => req.method === "POST" && req.url.includes("/api/v1/batch-dispatch")),
      "两步确认第一下不得发出批量派单请求",
    ).toBe(false);

    await confirmBtn.click();

    // 4. 200 逐项结果回报态：摘要 Notice + 原序 ItemList + 两个「已入队」与直达队列链接（BD-13）。
    await expect(dialog.getByText("已向 2 个工程派发任务")).toBeVisible({ timeout: 15_000 });
    await expect(
      dialog.getByText("已入队 2 · 已判重 0 · 安检拦截 0 · 无权/不存在 0 · 失败 0"),
    ).toBeVisible();
    const rows = resultsList(dialog).locator("li");
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText(alpha.displayName);
    await expect(rows.nth(0)).toContainText("已入队");
    await expect(rows.nth(0).getByRole("link", { name: "查看队列" })).toHaveAttribute(
      "href",
      `/projects/${alpha.id}/queue`,
    );
    await expect(rows.nth(1)).toContainText(beta.displayName);
    await expect(rows.nth(1)).toContainText("已入队");
    await expect(rows.nth(1).getByRole("link", { name: "查看队列" })).toHaveAttribute(
      "href",
      `/projects/${beta.id}/queue`,
    );

    // 5. 关闭弹窗后 /dev 聚焦区因缓存主动刷新立即显示 alpha 的新任务（BD-13）。
    await dialog.getByRole("button", { name: "关闭", exact: true }).last().click();
    await expect(dialog).toBeHidden();
    await expect(focusQueue(page).getByRole("list", { name: "在途任务列表" })).toContainText(
      taskText,
      { timeout: 15_000 },
    );

    // 6. 携带同一 dedupeKey 再次派单：逐项回报「已判重」，摘要为 info 且不新建重复任务（BD-09、BD-13）。
    await page.getByRole("button", { name: "批量派单", exact: true }).click();
    await expect(dialog).toBeVisible();
    await dialog.getByLabel("筛选目标工程").fill(beta.slug);
    await pickerList(dialog)
      .locator("li")
      .filter({ hasText: beta.slug })
      .getByRole("button", { name: "选择", exact: true })
      .click();
    await dialog.getByLabel("任务说明").fill(`${taskText}（重试）`);
    await dialog.getByText("判重键（可省）", { exact: true }).click();
    await dialog.getByLabel("判重键", { exact: true }).fill(dedupeKey);

    await dialog.getByRole("button", { name: "派发到 2 个工程", exact: true }).click();
    await dialog.getByRole("button", { name: /确认派发到 2 个工程/ }).click();
    await expect(dialog.getByText("全部 2 个工程已判重，未新建任务")).toBeVisible({
      timeout: 15_000,
    });
    await expect(
      dialog.getByText("已入队 0 · 已判重 2 · 安检拦截 0 · 无权/不存在 0 · 失败 0"),
    ).toBeVisible();
    await expect(resultsList(dialog).locator("li").nth(0)).toContainText("已判重");
    await expect(resultsList(dialog).locator("li").nth(1)).toContainText("已判重");

    // 7. 点击结果行「查看队列」直达 beta 队列页，验证 source="batch-dispatch" 与默认低优先级（BD-13）。
    await resultsList(dialog).locator("li").nth(1).getByRole("link", { name: "查看队列" }).click();
    await expect(page).toHaveURL(new RegExp(`/projects/${beta.id}/queue$`));
    const betaTaskRow = page.locator("li").filter({ hasText: taskText }).first();
    await expect(betaTaskRow).toBeVisible({ timeout: 15_000 });
    await expect(betaTaskRow).toContainText("来自 batch-dispatch");
    await expect(betaTaskRow).toContainText("优先级 低");

    clean();
  });

  test("422 安检拦截常显带请求号与命中明细并保留草稿、快捷多选、脱敏回报、430px 窄屏与深色零溢出", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const clean = watchForMistakes(page);
    const retry = String(test.info().retry);
    const pairTag = `bd-sec-${stamp}-${retry}`;

    await signIn(page, ACCOUNTS.main);
    const secA = await ensureProject(page, `${pairTag}-a`, `安检批派甲 ${stamp}-${retry}`);
    const secB = await ensureProject(page, `${pairTag}-b`, `安检批派乙 ${stamp}-${retry}`);

    await page.goto(`/dev?project=${secA.id}`);
    await expect(focusHeader(page)).toContainText(secA.displayName, { timeout: 15_000 });

    await page.getByRole("button", { name: "批量派单", exact: true }).click();
    const dialog = batchDialog(page);
    await expect(dialog).toBeVisible();

    // 1. 过滤到本组 2 个工程，验证「清空」与「选中前 20 个可见」快捷按钮（BD-12）。
    await dialog.getByLabel("筛选目标工程").fill(pairTag);
    await dialog.getByRole("button", { name: "清空", exact: true }).click();
    await expect(dialog.getByText("已选 0 / 20")).toBeVisible();
    await dialog.getByRole("button", { name: "选中前 20 个可见", exact: true }).click();
    await expect(dialog.getByText("已选 2 / 20")).toBeVisible();

    // 2. 422 batch_dispatch_text_blocked：对话框顶部常显带 requestId 与命中明细的 Notice，草稿保留（BD-13）。
    const mockToken = ["ghp", "0123456789abcdefghijklmn"].join("_");
    const blockedDraft = `批量安检拦截校验 ${stamp}-${retry} 令牌 ${mockToken}`;
    await page.route("**/api/v1/batch-dispatch", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      await route.fulfill({
        status: 422,
        contentType: "application/json",
        body: JSON.stringify({
          error: {
            code: "batch_dispatch_text_blocked",
            message: "安检拦下了这段任务说明：疑似向外传凭据",
            requestId: "e2e-bd-422",
            details: {
              hits: [
                { type: "github-token", count: 2 },
                { type: "jwt", count: 1 },
              ],
            },
          },
        }),
      });
    });

    await dialog.getByLabel("任务说明").fill(blockedDraft);
    await dialog.getByRole("button", { name: "派发到 2 个工程", exact: true }).click();
    await dialog.getByRole("button", { name: /确认派发到 2 个工程/ }).click();

    const alert = dialog.getByRole("alert");
    await expect(alert).toContainText("批量派单被安检拦下了", { timeout: 15_000 });
    await expect(alert).toContainText("github-token × 2、jwt × 1");
    await expect(alert).toContainText("请求号 e2e-bd-422");
    await expect(dialog.getByLabel("任务说明")).toHaveValue(blockedDraft);
    await expect(dialog.getByText("已选 2 / 20")).toBeVisible();
    await page.unroute("**/api/v1/batch-dispatch");

    // 3. 移出第 2 个工程后走单工程单步提交，命中真实后端规则脱敏并在结果行展示「已脱敏 1 项」（BD-13）。
    await pickerList(dialog)
      .locator("li")
      .filter({ hasText: secB.slug })
      .getByRole("button", { name: "已选" })
      .click();
    await expect(dialog.getByText("已选 1 / 20")).toBeVisible();
    await dialog.getByRole("button", { name: "派发到 1 个工程", exact: true }).click();
    await expect(dialog.getByText("已向 1 个工程派发任务")).toBeVisible({ timeout: 15_000 });
    await expect(resultsList(dialog)).toContainText("已脱敏 1 项");
    expect(await dialog.innerText()).not.toContain(mockToken);

    // 4. 430px 窄屏与深色主题下对话框结果态与编辑态均零横向溢出，Esc 正常关闭（BD-12、BD-13）。
    await page.setViewportSize({ width: 430, height: 860 });
    await expect
      .poll(async () => (await page.locator("aside").first().boundingBox())?.x ?? 0, {
        timeout: 10_000,
      })
      .toBeLessThanOrEqual(-240);
    await expectDialogFitsHorizontally(page);

    await dialog.getByRole("button", { name: "继续派发新一批", exact: true }).click();
    await expect(dialog.getByLabel("任务说明")).toBeVisible();
    await expectDialogFitsHorizontally(page);

    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();

    await page.getByRole("button", { name: "展开导航" }).click();
    await page.getByRole("button", { name: /主题：/ }).click();
    await page.getByRole("menuitemradio", { name: "深色" }).click();
    await expect(page.locator("html")).toHaveClass(/\bdark\b/);
    await page.keyboard.press("Escape");
    await expect
      .poll(async () => (await page.locator("aside").first().boundingBox())?.x ?? 0, {
        timeout: 10_000,
      })
      .toBeLessThanOrEqual(-240);

    await page.getByRole("button", { name: "批量派单", exact: true }).click();
    await expect(dialog).toBeVisible();
    await expectDialogFitsHorizontally(page);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();

    clean();
  });

  test("可见 0 个工程的普通用户不显示「批量派单」，可见 ≥1 个工程的普通用户可见（BD-12）", async ({
    browser,
    page,
    baseURL,
  }) => {
    test.setTimeout(90_000);
    const cleanAdmin = watchForMistakes(page);
    const retry = String(test.info().retry);

    await signIn(page, ACCOUNTS.main);
    const username = `e2e_bd_user_${stamp}_${retry}`;
    const password = "bd-user-password-1";
    const madeUser = await page.request.post("/api/v1/users", { data: { username, password } });
    expect(madeUser.status()).toBe(201);
    const userId = ((await madeUser.json()) as { account: { id: string } }).account.id;
    const proj = await ensureProject(
      page,
      `bd-member-${stamp}-${retry}`,
      `批派普通成员工程 ${stamp}-${retry}`,
    );
    cleanAdmin();

    const contextOptions = baseURL === undefined ? {} : { baseURL };
    const memberCtx = await browser.newContext(contextOptions);
    const memberPage = await memberCtx.newPage();
    const cleanMember = watchForMistakes(memberPage);

    await signIn(memberPage, { username, password });
    await memberPage.goto("/dev");
    await expect(memberPage.getByRole("heading", { level: 1, name: "开发工作台" })).toBeVisible({
      timeout: 15_000,
    });
    await expect(memberPage.getByText("还没有看得见的工程")).toBeVisible({ timeout: 15_000 });
    await expect(memberPage.getByRole("button", { name: "批量派单", exact: true })).toHaveCount(0);

    // 管理员把 1 个工程放进普通用户所在组后，普通用户刷新 /dev 即见「批量派单」按钮。
    const madeGroup = await page.request.post("/api/v1/groups", {
      data: { name: `批派可见组-${stamp}-${retry}`, memberIds: [userId] },
    });
    expect(madeGroup.status()).toBe(201);
    const groupId = ((await madeGroup.json()) as { group: { id: string } }).group.id;
    const assigned = await page.request.put(`/api/v1/groups/${groupId}/projects`, {
      data: { projectIds: [proj.id] },
    });
    expect(assigned.status()).toBe(200);

    await memberPage.reload();
    await expect(focusHeader(memberPage)).toContainText(proj.displayName, { timeout: 15_000 });
    await expect(memberPage.getByRole("button", { name: "批量派单", exact: true })).toBeVisible();

    cleanMember();
    await memberCtx.close();
  });
});
