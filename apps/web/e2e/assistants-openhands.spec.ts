// OpenHands assistant settings end-to-end walkthrough (2026-12-10, T-0114 design 1B §6 & §8 E2E-7):
// Runs in the serial `chromium-platform` project so it never interferes with parallel `assistants.spec.ts`.
// Covers command-free OpenHands registration, field-level validation on illegal skill names, "OpenHands" &
// "服务在线" badges, model + skills whitelist display, `试一下` probe (`{ ok: true }`, latency + "回了：好"),
// editing model & skills, 430×932 narrow fit, and deterministic restoration in `afterAll`.
import { expect, test } from "@playwright/test";
import { ACCOUNTS } from "./accounts.ts";
import {
  fillAssistantForm,
  openSettings,
  readConfigs,
  registerButton,
  restoreSharedState,
  rowOf,
  type Created,
} from "./assistants-kit.ts";
import { expectFitsHorizontally } from "./servers-kit.ts";
import { signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

const stamp = Date.now().toString(36);
const mine: Created = { assistants: [], originalDefaultId: "" };

test.describe.serial("OpenHands 助手登记与探活（/settings，E2E-7）", () => {
  test.afterAll(async ({ browser }) => {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await signIn(page, ACCOUNTS.main);
      await restoreSharedState(page.request, mine, () => undefined);
    } finally {
      await context.close();
    }
  });

  test("选 OpenHands 免填命令、校验技能短名、显示服务在线与试一下探活延迟、编辑白名单及 430×932 零溢出", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const clean = watchForMistakes(page);
    await signIn(page, ACCOUNTS.main);

    await openSettings(page);
    await registerButton(page).click();
    const dialog = page.getByRole("dialog", { name: "登记助手" });
    await expect(dialog).toBeVisible();

    // 切换种类为 OpenHands：无需填写启动命令，隐藏「可执行文件」与「固定参数」，展开模型与技能白名单。
    await dialog.getByLabel("种类", { exact: true }).selectOption("openhands");
    await expect(dialog.getByLabel("可执行文件", { exact: true })).toHaveCount(0);
    await expect(dialog.getByLabel("固定参数", { exact: true })).toHaveCount(0);
    await expect(dialog.getByLabel("技能白名单", { exact: true })).toBeVisible();
    await expect(dialog).toContainText("无需填写启动命令");

    // 非法技能短名（含中文/空格）在前端字段级 role="alert" 直接拦截，零原生弹窗。
    const name = `OpenHands 主力-${stamp}-${String(test.info().retry)}`;
    await fillAssistantForm(dialog, {
      name,
      model: "claude-sonnet-4-5",
      effort: "high",
      skills: "非法中文技能",
    });
    await dialog.getByRole("button", { name: "登记", exact: true }).click();
    await expect(dialog.getByRole("alert")).toContainText("1 到 40 个字母");

    // 改为合规技能白名单并免命令保存。
    await dialog.getByLabel("技能白名单", { exact: true }).fill("repo-guide\ntdd-workflow");
    await dialog.getByRole("button", { name: "登记", exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });

    const configs = await readConfigs(page);
    const created = configs.find((item) => item.name === name);
    expect(created?.adapter).toBe("openhands");
    if (created !== undefined) mine.assistants.push(created.id);

    const row = rowOf(page, name);
    await expect(row).toBeVisible();
    await expect(row).toContainText("OpenHands");
    await expect(row).toContainText("claude-sonnet-4-5");
    await expect(row).toContainText("技能 2 项");
    await expect(row).toContainText("服务在线");

    // 点「试一下」探活：后端调假 OpenHands 服务回 { ok: true }，常显「通了」、耗时与「回了：好」。
    await row.getByRole("button", { name: "试一下", exact: true }).click();
    await expect(row.getByText("通了", { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(row).toContainText(/用了 \d+(?:\.\d+)? 秒/);
    await expect(row).toContainText("回了：好");

    // 编辑助手更新技能白名单，窄屏 430×932 核验零横向滚动条。
    await row.getByRole("button", { name: "编辑", exact: true }).click();
    const editDialog = page.getByRole("dialog", { name: "编辑助手" });
    await expect(editDialog).toBeVisible();
    await editDialog.getByLabel("技能白名单", { exact: true }).fill("repo-guide");
    await editDialog.getByRole("button", { name: "保存", exact: true }).click();
    await expect(editDialog).toBeHidden({ timeout: 15_000 });
    await expect(row).toContainText("技能 1 项");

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
