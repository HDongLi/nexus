// The settings page's「助手」panel the way an administrator uses it (design 04b「页面」/「验证」, T-0069):
// register a line-protocol assistant and it is in the list and available; probe it and the reply shows in the
// row; rename takes; making it the default leaves one default badge; removing takes two clicks and says what
// it does; a session still using it blocks removal and the reason stays; a non-admin gets neither the entry
// nor the page; and it all works in a narrow window. And not once a native dialog.
//
// Parallel isolation (2026-12-02, after CI round 86 went red on the mainline): spec files run in parallel and
// share one backend. The seeded assistants are only read here. The default is put back inside the test that
// changed it, and everything this spec creates is removed again in afterAll — which runs even when a failed
// test makes the serial group skip the rest. ACCOUNTS.other only ever signs in and asserts he sees nothing.
import { expect, test, type Page } from "@playwright/test";
import {
  type Created,
  fakeAssistantPath,
  list,
  openSettings,
  readConfigs,
  registerAssistant,
  restoreSharedState,
  rowOf,
  settingsNav,
} from "./assistants-kit.ts";
import { ACCOUNTS } from "./accounts.ts";
import { expectFitsHorizontally } from "./servers-kit.ts";
import { shot } from "./shots.ts";
import { signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

// The stamp keeps names unique even if a leftover database from an earlier run is still around.
const suffix = Date.now().toString(36);
const assistantName = `演示助手 ${suffix}`;
const renamedName = `改名后的助手 ${suffix}`;
const disposableName = `一次性的助手 ${suffix}`;
const narrowName = `窄屏登记的助手 ${suffix}`;
const projectSlug = `e2e-asst-proj-${suffix}`;
const chatName = `e2e-asst-chat-${suffix}`;

const CONFIG_ROUTE = /\/api\/v1\/assistants\/config$/;
const PROBE_ROUTE = /\/api\/v1\/assistants\/[^/]+\/probe$/;

/** 本 spec 建的、要收尾的东西（afterAll 的 restoreSharedState 据此还原）。 */
const mine: Created & { mainId: string } = {
  assistants: [],
  originalDefaultId: "",
  mainId: "",
};

async function openSettingsSignedIn(page: Page): Promise<void> {
  await signIn(page);
  await openSettings(page);
}

test.describe.serial("设置页的助手一栏", () => {
  test("进页面：侧栏有「设置」，种子灌进来的助手都在清单里；拉取失败和空清单都如实说", async ({
    page,
  }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await page.goto("/system");
    await expect(settingsNav(page)).toBeVisible();
    await settingsNav(page).click();
    await expect(page.getByRole("heading", { level: 1, name: "设置" })).toBeVisible();
    await expect(
      page.getByText("会话和沙盒用这些助手干活。改了只影响之后启动的会话。"),
    ).toBeVisible();

    // 记下进来时哪一条是默认：后面「设为默认」的用例要把它设回去（并行隔离）。
    const configs = await readConfigs(page);
    const original = configs.find((item) => item.isDefault);
    expect(original, "种子灌进来之后应该恰有一条是默认").toBeDefined();
    mine.originalDefaultId = original?.id ?? "";
    expect(configs.length).toBeGreaterThan(0);
    for (const item of configs) {
      const row = rowOf(page, item.name);
      await expect(row).toBeVisible({ timeout: 15_000 });
      await expect(row).toContainText(
        item.adapter === "claude-code" ? "Claude Code" : "通用线协议",
      );
      await expect(row).toContainText(item.available ? "找得到命令" : "找不到命令");
    }
    await expect(list(page).getByText("默认", { exact: true })).toHaveCount(1);
    await expect(page.getByText("正在取助手")).toHaveCount(0);
    await shot(page, "01-settings-list");

    // 拉取失败如实说，不冒充「还没有」。
    await page.route(CONFIG_ROUTE, (route) => route.abort());
    await page.reload();
    await expect(page.getByText("助手清单拉取失败")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("还没有助手。")).toHaveCount(0);
    await shot(page, "02-settings-fetch-failed");
    await page.unroute(CONFIG_ROUTE);

    // 空清单如实说，不显示成「加载中」。
    await page.route(CONFIG_ROUTE, (route) => route.fulfill({ json: { assistants: [] } }));
    await page.reload();
    await expect(page.getByText("还没有助手。登记一个")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("正在取助手")).toHaveCount(0);
    await shot(page, "03-settings-empty");
    await page.unroute(CONFIG_ROUTE);
    clean();
  });

  test("登记一个通用线协议的假助手：清单里有了、找得到命令", async ({ page }) => {
    const clean = watchForMistakes(page);
    await openSettingsSignedIn(page);
    // 先看一眼选 Claude Code 时的表单（设计 04b「页面」）：可执行文件缺省填 claude、多出模型和用力程度、
    // 固定参数收起。只看不存，取消掉。
    await page.getByRole("button", { name: "登记助手" }).first().click();
    const peek = page.getByRole("dialog", { name: "登记助手" });
    await expect(peek).toBeVisible();
    await expect(peek.getByLabel("固定参数", { exact: true })).toBeVisible();
    await peek.getByLabel("种类", { exact: true }).selectOption("claude-code");
    await expect(peek.getByLabel("可执行文件", { exact: true })).toHaveValue("claude");
    await expect(peek.getByLabel("模型", { exact: true })).toBeVisible();
    await expect(peek.getByLabel("用力程度", { exact: true })).toBeVisible();
    await expect(peek.getByLabel("固定参数", { exact: true })).toHaveCount(0);
    await expect(peek.getByText("例如 ANTHROPIC_AUTH_TOKEN、ANTHROPIC_BASE_URL")).toBeVisible();
    await shot(page, "04-create-dialog-claude-code");
    await peek.getByRole("button", { name: "取消", exact: true }).click();
    await expect(peek).toBeHidden();
    // 环境变量带上任务模式（同种子那一份）：万一它一时成了默认，别的 spec 的队列任务照常能做。
    await registerAssistant(page, {
      name: assistantName,
      executable: process.execPath,
      args: fakeAssistantPath,
      env: "FAKE_TASK_MODE=1",
    });
    const row = rowOf(page, assistantName);
    await expect(row).toBeVisible({ timeout: 15_000 });
    await expect(row).toContainText("通用线协议");
    await expect(row).toContainText("找得到命令");
    // 没有默认徽章（这一行有「设为默认」按钮，所以不能拿「默认」两个字当整行的子串找）。
    await expect(row.getByText("默认", { exact: true })).toHaveCount(0);
    const added = (await readConfigs(page)).find((item) => item.name === assistantName);
    expect(added).toBeDefined();
    mine.mainId = added?.id ?? "";
    mine.assistants.push(mine.mainId);
    // 存下来的就是填的：可执行文件加一个固定参数、一项固定值。
    const saved = await page.request.get("/api/v1/assistants/config");
    const full = (
      (await saved.json()) as {
        assistants: { id: string; command: string[]; env: Record<string, string> }[];
      }
    ).assistants.find((item) => item.id === mine.mainId);
    expect(full?.command).toEqual([process.execPath, fakeAssistantPath]);
    expect(full?.env).toEqual({ FAKE_TASK_MODE: "1" });
    clean();
  });

  test("试一下：在途时按钮锁住、字换成「正在试…」；通了一行成功提示带回话；刷新后不残留", async ({
    page,
  }) => {
    const clean = watchForMistakes(page);
    await openSettingsSignedIn(page);
    const row = rowOf(page, assistantName);
    // 先经接口问一次回话是什么（假助手是回声：回的就是那一句），页面上显示的回话要和它一样。
    const probe = await page.request.post(`/api/v1/assistants/${mine.mainId}/probe`);
    expect(probe.status()).toBe(200);
    const first = (await probe.json()) as { ok: boolean; reply?: string; reason?: string };
    expect(first.ok, first.reason).toBe(true);
    // 把页面那一次探测拖住一拍，好看清在途的样子。
    await page.route(PROBE_ROUTE, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      await route.continue();
    });
    await row.getByRole("button", { name: "试一下", exact: true }).click();
    await expect(row.getByRole("button", { name: "正在试…" })).toBeDisabled();
    // 一个请求在途时整行锁住。
    await expect(row.getByRole("button", { name: "编辑", exact: true })).toBeDisabled();
    await expect(row).toContainText("通了", { timeout: 15_000 });
    await expect(row).toContainText(`秒，回了：${first.reply ?? ""}`);
    await expect(row).not.toContainText("正在试");
    await shot(page, "04-probe-ok");
    await page.unroute(PROBE_ROUTE);

    // 不持久化：刷新就没了。
    await page.reload();
    await expect(rowOf(page, assistantName)).toBeVisible({ timeout: 15_000 });
    await expect(rowOf(page, assistantName)).not.toContainText("回了：");
    clean();
  });

  test("改名生效；编辑对话框里编号只读", async ({ page }) => {
    const clean = watchForMistakes(page);
    await openSettingsSignedIn(page);
    await rowOf(page, assistantName).getByRole("button", { name: "编辑", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "编辑助手" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText(new RegExp(`编号 ${mine.mainId}`))).toBeVisible();
    await shot(page, "05-edit-dialog-top");
    await dialog.evaluate((element) => element.scrollTo(0, element.scrollHeight));
    await shot(page, "05-edit-dialog-bottom");
    await dialog.getByLabel("名字", { exact: true }).fill(renamedName);
    await dialog.getByRole("button", { name: "保存", exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });
    await expect(rowOf(page, renamedName)).toBeVisible({ timeout: 15_000 });
    await expect(rowOf(page, assistantName)).toHaveCount(0);
    const after = (await readConfigs(page)).find((item) => item.id === mine.mainId);
    expect(after?.name).toBe(renamedName);
    clean();
  });

  test("设为默认后只有一条带默认徽章；原来的默认设回去", async ({ page }) => {
    const clean = watchForMistakes(page);
    await openSettingsSignedIn(page);
    const mineRow = rowOf(page, renamedName);
    await mineRow.getByRole("button", { name: "设为默认", exact: true }).click();
    await expect(mineRow.getByText("默认", { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(list(page).getByText("默认", { exact: true })).toHaveCount(1);
    // 自己已是默认：这一行不再画「设为默认」。
    await expect(mineRow.getByRole("button", { name: "设为默认", exact: true })).toHaveCount(0);
    // 还原（并行隔离）：把进来时那一条默认设回去，我这一行的「设为默认」回来。
    const originalName = (await readConfigs(page)).find(
      (item) => item.id === mine.originalDefaultId,
    )?.name;
    expect(originalName).toBeDefined();
    const original = rowOf(page, originalName ?? "");
    await original.getByRole("button", { name: "设为默认", exact: true }).click();
    await expect(original.getByText("默认", { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(list(page).getByText("默认", { exact: true })).toHaveCount(1);
    await expect(mineRow.getByText("默认", { exact: true })).toHaveCount(0);
    await expect(mineRow.getByRole("button", { name: "设为默认", exact: true })).toBeVisible();
    const restored = (await readConfigs(page)).find((item) => item.isDefault);
    expect(restored?.id).toBe(mine.originalDefaultId);
    clean();
  });

  test("移除不在用的：要点两下，确认态说明后果；移除后消失", async ({ page }) => {
    const clean = watchForMistakes(page);
    await openSettingsSignedIn(page);
    await registerAssistant(page, {
      name: disposableName,
      executable: process.execPath,
      args: fakeAssistantPath,
    });
    const disposable = (await readConfigs(page)).find((item) => item.name === disposableName);
    expect(disposable).toBeDefined();
    mine.assistants.push(disposable?.id ?? "");
    const row = rowOf(page, disposableName);
    const remove = row.getByRole("button", { name: "移除", exact: true });
    // 第一下只是进入确认态：按钮换了字，后果常显，这一行还在。
    await remove.click();
    await expect(row.getByRole("button", { name: "再点一次确认" })).toBeVisible();
    await expect(row.getByText("移除后新会话不能再选它；对话记录都还在")).toBeVisible();
    await expect(row).toBeVisible();
    await shot(page, "06-remove-armed");
    // 第二下真的删。
    await row.getByRole("button", { name: "再点一次确认" }).click();
    await expect(rowOf(page, disposableName)).toHaveCount(0, { timeout: 15_000 });
    mine.assistants = mine.assistants.filter((id) => id !== disposable?.id);
    clean();
  });

  test("被在用的会话拦下：原因常显在这一行，条目还在", async ({ page }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    // 建一个工程，在里面点名我这一条助手建一个聊天位（建会话不起进程）：会话行上记着用它、没收起，助手就删不掉。
    const project = await page.request.post("/api/v1/projects", { data: { slug: projectSlug } });
    expect(project.status()).toBe(201);
    const projectId = ((await project.json()) as { project: { id: string } }).project.id;
    const chat = await page.request.post(`/api/v1/projects/${projectId}/sessions`, {
      data: { kind: "chat", name: chatName, assistant: mine.mainId },
    });
    expect(chat.status()).toBe(201);
    mine.project = {
      id: projectId,
      sessionId: ((await chat.json()) as { session: { id: string } }).session.id,
    };
    await openSettings(page);
    const row = rowOf(page, renamedName);
    await row.getByRole("button", { name: "移除", exact: true }).click();
    await row.getByRole("button", { name: "再点一次确认" }).click();
    await expect(row.getByText("还有会话在用这个助手")).toBeVisible({ timeout: 15_000 });
    await expect(row.getByText("先在会话页把用它的会话收起")).toBeVisible();
    // 常显，不会自己消失；这一行还在。
    await page.waitForTimeout(1_200);
    await expect(row.getByText("还有会话在用这个助手")).toBeVisible();
    await expect(row).toBeVisible();
    await expect(row.getByRole("button", { name: "移除", exact: true })).toBeVisible();
    await shot(page, "07-in-use");
    clean();
  });

  test("非管理员：侧栏没有「设置」，直接敲地址是挡板卡，不发管理请求", async ({ page }) => {
    const clean = watchForMistakes(page);
    const asked: string[] = [];
    page.on("request", (request) => asked.push(request.url()));
    // 只登录、只断言他什么都看不见：不给他任何东西（并行隔离规矩）。
    await signIn(page, ACCOUNTS.other);
    await expect(page.getByRole("link", { name: "设置" })).toHaveCount(0);
    await page.goto("/settings");
    await expect(page.getByText("需要管理员")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("list", { name: "助手清单" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "登记助手" })).toHaveCount(0);
    expect(asked.filter((url) => url.includes("/api/v1/assistants"))).toEqual([]);
    clean();
  });

  test("窄窗口：清单能用；对话框占满宽度、内部滚动，输入框各占一整行", async ({ page }) => {
    const clean = watchForMistakes(page);
    await page.setViewportSize({ width: 430, height: 760 });
    await openSettingsSignedIn(page);
    await expectFitsHorizontally(page);
    const row = rowOf(page, renamedName);
    await expect(row.getByRole("button", { name: "试一下", exact: true })).toBeVisible();
    // 动作折到名字下面一行：动作行的左缘和头像对齐，不在名字右边。
    const [avatar, actions] = await Promise.all([
      row.locator("span").first().boundingBox(),
      row.getByRole("button", { name: "编辑", exact: true }).boundingBox(),
    ]);
    expect(avatar).not.toBeNull();
    expect(actions).not.toBeNull();
    expect(actions?.y ?? 0).toBeGreaterThanOrEqual((avatar?.y ?? 0) + 32);
    await shot(page, "08-narrow-list");

    await page.getByRole("button", { name: "登记助手" }).first().click();
    const dialog = page.getByRole("dialog", { name: "登记助手" });
    await expect(dialog).toBeVisible();
    await expectFitsHorizontally(page);
    await shot(page, "09-narrow-dialog-top");
    await dialog.evaluate((element) => element.scrollTo(0, element.scrollHeight));
    await shot(page, "09-narrow-dialog-bottom");
    await dialog.evaluate((element) => element.scrollTo(0, 0));
    // 对话框占满宽度：和视口只差两侧各一档留白；高度不超过视口，内容在里面滚。
    const box = await dialog.boundingBox();
    expect(box).not.toBeNull();
    expect(430 - (box?.width ?? 0)).toBeLessThanOrEqual(2 * 16 + 1);
    expect(box?.height ?? 0).toBeLessThanOrEqual(760);
    // 输入框各占一整行：看得见的几个输入框一样宽，宽度就是对话框去掉两侧留白（再让出一根滚动条的宽度）。
    const widths = await dialog.evaluate((element) =>
      [
        ...element.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
          "input, textarea, select",
        ),
      ].map((field) => field.getBoundingClientRect().width),
    );
    expect(widths.length).toBeGreaterThanOrEqual(5);
    expect(Math.max(...widths) - Math.min(...widths)).toBeLessThanOrEqual(1);
    expect(widths[0] ?? 0).toBeGreaterThanOrEqual((box?.width ?? 0) - 2 * (16 + 24) - 24);

    await dialog.getByLabel("名字", { exact: true }).fill(narrowName);
    await dialog.getByLabel("可执行文件", { exact: true }).fill(process.execPath);
    await dialog.getByLabel("固定参数", { exact: true }).fill(fakeAssistantPath);
    await dialog.getByRole("button", { name: "登记", exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });
    await expect(rowOf(page, narrowName)).toBeVisible({ timeout: 15_000 });
    await expectFitsHorizontally(page);
    const narrow = (await readConfigs(page)).find((item) => item.name === narrowName);
    expect(narrow).toBeDefined();
    mine.assistants.push(narrow?.id ?? "");
    clean();
  });

  test.afterAll(async ({ browser }) => {
    // 还原公共状态（并行隔离规矩）。放在 afterAll 而不是最后一条用例：串行的一组里前面红了后面不跑，
    // 收尾却一定要做。每一步记进注解，红的时候看得到停在哪一步。
    const baseURL = test.info().project.use.baseURL;
    if (baseURL === undefined) return;
    const context = await browser.newContext({ baseURL });
    const note = (text: string): void => {
      test.info().annotations.push({ type: "cleanup", description: text });
    };
    try {
      // 登录的请求体是严格对象：只带用户名和口令（ACCOUNTS.main 还带着 admin 一项）。
      const login = await context.request.post("/api/v1/auth/login", {
        data: { username: ACCOUNTS.main.username, password: ACCOUNTS.main.password },
      });
      note(`登录 ${String(login.status())}`);
      if (login.status() === 200) await restoreSharedState(context.request, mine, note);
    } finally {
      await context.close();
    }
  });
});
