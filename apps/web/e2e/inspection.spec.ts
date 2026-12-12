// The settings page's「安检」panel the way an administrator uses it (design 12「端到端」, spec IN-36, T-0096): the
// status line; self-test with its standing result; saving the threshold and seeing the line follow; closing the gate with
// two clicks while a colleague's message goes out unredacted, and opening it again with the same message redacted; the
// model layer online against the in-repo fake and a message with「密码」in it flagged; offline against a dead address and
// the unanswered reason shown; an ftp:// address refused with a sentence next to the field; a non-admin with neither the
// entry nor the page; and the whole panel usable in a narrow window. And not once a native dialog.
//
// It runs in its own project (chromium-platform, playwright.config.ts): it closes the gate and changes the model layer's
// address, which is platform-wide state, so it waits until every other spec has finished. beforeAll and afterAll put the
// configuration back to its defaults, so a retry does not inherit the previous attempt's changes. The colleague and his
// project are created through the API with names carrying the attempt (accounts.ts's rule: never touch e2e_other).
import { expect, test } from "@playwright/test";
import { ACCOUNTS } from "./accounts.ts";
import {
  MATE_PROJECT_NAME,
  MODEL_PORT,
  PASSWORD_MESSAGE,
  SECRET_MESSAGE,
  SELFTEST_ROUTE,
  STATUS_ROUTE,
  closeGate,
  closeGateArmed,
  closeMate,
  countKind,
  formBoxes,
  mateLatest,
  mateOf,
  mateSend,
  mateTranscript,
  mateUserTexts,
  modelSwitch,
  narrowShots,
  openGate,
  openMate,
  openSettingsAsAdmin,
  panel,
  readStatus,
  records,
  restoreDefaultConfig,
  saveButton,
  selftestBusy,
  selftestButton,
  statusLine,
  stubStatusEmptyRecent,
  stubStatusFailed,
  thresholdField,
  timeoutField,
  urlField,
  withAdmin,
} from "./inspection-kit.ts";
import {
  expectConfirmFollowsGateClosedElsewhere,
  expectFieldNotesClearOnEdit,
  expectSelftestLockedWhileSaving,
} from "./inspection-steps.ts";
import { freePort } from "./ports.ts";
import { expectFitsHorizontally } from "./servers-kit.ts";
import { shot } from "./shots.ts";
import { signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

test.describe.serial("设置页的安检一栏", () => {
  test.beforeAll(async ({ browser }) => {
    // 从缺省开始：重试的那一轮不带着上一轮改过的配置。
    await withAdmin(browser, restoreDefaultConfig);
  });

  test("进页面：闸开着、模型层没开；取失败和空记录都如实说", async ({ page }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await page.goto("/system");
    await page.getByRole("link", { name: "设置", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name: "设置" })).toBeVisible();
    const line = statusLine(page);
    await expect(line).toBeVisible({ timeout: 15_000 });
    await expect(line.getByText("闸：开", { exact: true })).toBeVisible();
    await expect(line.getByText("模型层：没开", { exact: true })).toBeVisible();
    await expect(line.getByText("模型层没开：规则层照常工作。")).toBeVisible();
    await expect(line.getByText("疑似线 0.85", { exact: true })).toBeVisible();
    await expect(line.getByText("最近没有没答上的", { exact: true })).toBeVisible();
    // 「助手」在上、「安检」在下；凭据只有一句和「已配」的徽章，三个框里没有凭据的份；没有不同的，保存点不动。
    const [above, below] = await Promise.all([
      page.getByRole("region", { name: "助手", exact: true }).boundingBox(),
      panel(page).boundingBox(),
    ]);
    expect(below?.y ?? 0).toBeGreaterThanOrEqual((above?.y ?? 0) + (above?.height ?? 0));
    await expect(panel(page).getByText("已配", { exact: true })).toBeVisible();
    await expect(panel(page).getByRole("textbox")).toHaveCount(3);
    await expect(modelSwitch(page)).not.toBeChecked();
    await expect(saveButton(page)).toBeDisabled();
    // 宽屏下三个框和保存在一条线上（审查 D-04）：顶边一样高，提示折几行都不该把框顶得不齐。
    const tops = (await formBoxes(page)).map((box) => box?.y ?? -1);
    expect(Math.max(...tops) - Math.min(...tops)).toBeLessThanOrEqual(1);
    await shot(page, "insp-01-status");

    // 取失败如实说：服务器回了 500，错误条带它的请求号，四块都不下结论（没有状态行、没有控件、没有清单）。
    // （浏览器根本没连上时没有请求号，那一种不拿「请求号」来验。）
    await stubStatusFailed(page);
    await page.reload();
    await expect(panel(page).getByText("状态拉取失败")).toBeVisible({ timeout: 15_000 });
    await expect(panel(page).getByText("req-e2e-inspection-1")).toBeVisible();
    await expect(panel(page).getByText("状态没取到，这一块先不下结论。")).toHaveCount(4);
    await expect(statusLine(page)).toHaveCount(0);
    await expect(closeGate(page)).toHaveCount(0);
    await expect(selftestButton(page)).toHaveCount(0);
    await expect(records(page)).toHaveCount(0);
    await shot(page, "insp-02-fetch-failed");
    await page.unroute(STATUS_ROUTE);

    // 空记录如实说，不显示成「正在取」。
    await stubStatusEmptyRecent(page);
    await page.reload();
    await expect(panel(page).getByText("还没有记录", { exact: true })).toBeVisible({
      timeout: 15_000,
    });
    await expect(statusLine(page).getByText("闸：开", { exact: true })).toBeVisible();
    await page.unroute(STATUS_ROUTE);
    clean();
  });

  test("自检：在途时锁住、字换成「正在自检…」；通过是一句成功提示，最近的记录多一条自检；刷新后不残留", async ({
    page,
  }) => {
    const clean = watchForMistakes(page);
    await openSettingsAsAdmin(page);
    const before = await countKind(page, "selftest");
    // 把那一次自检拖住一拍，好看清在途的样子。
    await page.route(SELFTEST_ROUTE, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 800));
      await route.continue();
    });
    await selftestButton(page).click();
    await expect(selftestBusy(page)).toBeDisabled();
    await expect(panel(page).getByText("自检通过：假密钥已脱敏，正常讨论未误杀")).toBeVisible({
      timeout: 15_000,
    });
    await page.unroute(SELFTEST_ROUTE);
    // 闸开着：没有「闸现在关着」那一句。
    await expect(panel(page).getByText("闸现在关着")).toHaveCount(0);
    await expect(records(page).locator("li").first()).toContainText("自检通过", {
      timeout: 15_000,
    });
    await expect(records(page).getByText("自检", { exact: true })).toHaveCount(before + 1);
    await shot(page, "insp-03-selftest-passed");
    // 保存在途时自检也锁着（审查 D-02）：点不动，上一次的结果不清；保存落定之后又能点。
    await expectSelftestLockedWhileSaving(page);
    // 结果不持久化：刷新就没了。
    await page.reload();
    await expect(statusLine(page)).toBeVisible({ timeout: 15_000 });
    await expect(panel(page).getByText("自检通过：假密钥已脱敏")).toHaveCount(0);
    clean();
  });

  test("阈值从 0.85 改成 0.9：只发这一个键，状态行跟着变；没有不同的，保存点不动", async ({
    page,
  }) => {
    const clean = watchForMistakes(page);
    await openSettingsAsAdmin(page);
    const sent: unknown[] = [];
    page.on("request", (request) => {
      if (request.method() === "PATCH" && request.url().includes("/api/v1/inspection/config"))
        sent.push(request.postDataJSON());
    });
    await thresholdField(page).fill("0.9");
    await expect(saveButton(page)).toBeEnabled();
    await saveButton(page).click();
    await expect(statusLine(page).getByText("疑似线 0.9", { exact: true })).toBeVisible({
      timeout: 15_000,
    });
    await expect(saveButton(page)).toBeDisabled();
    expect(sent).toEqual([{ model: { threshold: 0.9 } }]);
    expect((await readStatus(page)).config.model.threshold).toBe(0.9);
    clean();
  });

  test("关闸要点两下：第一下出现后果、过 8 秒复原；关掉后同事的消息是原文、没有命中；开回来再发同一条就脱敏", async ({
    page,
    browser,
  }) => {
    test.setTimeout(150_000);
    const clean = watchForMistakes(page);
    await openSettingsAsAdmin(page);
    await closeGate(page).click();
    await expect(closeGateArmed(page)).toBeVisible();
    await expect(panel(page).getByText("关了之后，发给代理的消息不再脱敏。")).toBeVisible();
    await shot(page, "insp-04-gate-armed");
    // 确认态跟着现状走（审查 D-05）：确认态里闸在别处被关掉，「关闸」被「开闸」替掉，后果那一句也收起；
    // 这一步收尾把闸开回来、重新进入确认态，走查接着往下走。
    await expectConfirmFollowsGateClosedElsewhere(page);
    // 过 8 秒再点不算确认：按钮已经复原成「关闸」，后果那一句收起。
    await page.waitForTimeout(8_500);
    await expect(closeGate(page)).toBeVisible();
    await expect(panel(page).getByText("关了之后，发给代理的消息不再脱敏。")).toHaveCount(0);
    // 再点两下才关掉。
    await closeGate(page).click();
    await closeGateArmed(page).click();
    await expect(statusLine(page).getByText("闸：关", { exact: true })).toBeVisible({
      timeout: 15_000,
    });
    await expect(openGate(page)).toBeVisible();
    await expect(closeGate(page)).toHaveCount(0);

    const colleague = await openMate(page, browser);
    const hitsBefore = await countKind(page, "redaction");
    await mateSend(colleague, SECRET_MESSAGE);
    // 轨迹里是原文：关着闸不脱敏，最近记录里也没有多一条「命中」。
    await expect.poll(() => mateLatest(colleague), { timeout: 30_000 }).toBe(SECRET_MESSAGE);
    expect(await countKind(page, "redaction")).toBe(hitsBefore);

    // 开回来，再发同一条：这次脱敏，最近记录多一条「命中」，带着工程名。
    await openGate(page).click();
    await expect(statusLine(page).getByText("闸：开", { exact: true })).toBeVisible({
      timeout: 15_000,
    });
    await mateSend(colleague, SECRET_MESSAGE);
    await expect
      .poll(() => mateLatest(colleague), { timeout: 30_000 })
      .toContain("[REDACTED:github-token]");
    await expect.poll(() => countKind(page, "redaction"), { timeout: 30_000 }).toBe(hitsBefore + 1);
    const hit = records(page)
      .locator("li")
      .filter({ hasText: "发给代理 · github-token×1" })
      .first();
    await expect(hit).toBeVisible({ timeout: 20_000 });
    await expect(hit).toContainText(`工程 ${MATE_PROJECT_NAME}`, { timeout: 20_000 });
    clean();
  });

  test("填上假模型层的地址、打开模型层：看到「在线」；同事发一条带「密码」却不含凭据的消息，照常发出，多一条「疑似」", async ({
    page,
    browser,
  }) => {
    test.setTimeout(150_000);
    const clean = watchForMistakes(page);
    expect(MODEL_PORT, "run.ts 没给假模型层的端口").toBeGreaterThan(0);
    await openSettingsAsAdmin(page);
    const colleague = await openMate(page, browser);
    await urlField(page).fill(`http://127.0.0.1:${MODEL_PORT}`);
    await saveButton(page).click();
    await expect(saveButton(page)).toBeDisabled({ timeout: 15_000 });
    await modelSwitch(page).click();
    await expect(modelSwitch(page)).toBeChecked();
    // 存了地址和开关，平台立刻探一次；页面跟着变的时延至多一轮轮询（规格 IN-34 说 60 秒内）。
    await expect(statusLine(page).getByText("模型层：在线", { exact: true })).toBeVisible({
      timeout: 30_000,
    });
    await expect(statusLine(page)).toContainText(/上次探活 .+，自报 fake-engine/);
    await shot(page, "insp-05-model-online");

    const flaggedBefore = await countKind(page, "flagged");
    await mateSend(colleague, PASSWORD_MESSAGE);
    await expect.poll(() => mateLatest(colleague), { timeout: 30_000 }).toBe(PASSWORD_MESSAGE);
    // 轨迹里多一条「安检提示…」（事后问模型层判的，只有类型、序号和置信度）；管理员的最近记录多一条「疑似」。
    await expect
      .poll(
        () =>
          mateTranscript(colleague).then((entries) =>
            entries.some(
              (entry) => entry.kind === "system" && entry.text.startsWith("安检提示：第"),
            ),
          ),
        { timeout: 30_000 },
      )
      .toBe(true);
    await expect
      .poll(() => countKind(page, "flagged"), { timeout: 30_000 })
      .toBe(flaggedBefore + 1);
    const flagged = records(page).locator("li").filter({ hasText: "置信 90%" }).first();
    await expect(flagged).toBeVisible({ timeout: 20_000 });
    await expect(flagged).toContainText(`工程 ${MATE_PROJECT_NAME}`, { timeout: 20_000 });
    clean();
  });

  test("地址改成一个不通的：看到「离线」；同事再发一条带「密码」的消息，照常发出，状态行说最近一次没答上的原因", async ({
    page,
  }) => {
    test.setTimeout(150_000);
    const clean = watchForMistakes(page);
    await openSettingsAsAdmin(page);
    const colleague = mateOf();
    // 一个不通的地址：此刻探出来空闲的端口，没有谁在监听。
    const deadPort = await freePort(MODEL_PORT + 1);
    await urlField(page).fill(`http://127.0.0.1:${deadPort}`);
    await saveButton(page).click();
    await expect(saveButton(page)).toBeDisabled({ timeout: 15_000 });
    await expect(statusLine(page).getByText("模型层：离线", { exact: true })).toBeVisible({
      timeout: 60_000,
    });
    const [unansweredBefore, messagesBefore] = await Promise.all([
      countKind(page, "unanswered"),
      mateUserTexts(colleague).then((texts) => texts.length),
    ]);
    await mateSend(colleague, PASSWORD_MESSAGE);
    // 消息照常发出（没答上不拦、不改）。
    await expect
      .poll(() => mateUserTexts(colleague).then((texts) => texts.length), { timeout: 30_000 })
      .toBe(messagesBefore + 1);
    await expect(statusLine(page)).toContainText(/最近一次没答上：.+（连不上模型层）/, {
      timeout: 60_000,
    });
    await expect
      .poll(() => countKind(page, "unanswered"), { timeout: 30_000 })
      .toBe(unansweredBefore + 1);
    await expect(
      records(page).locator("li").filter({ hasText: "连不上模型层" }).first(),
    ).toBeVisible({ timeout: 20_000 });
    await shot(page, "insp-06-model-offline");
    clean();
  });

  test("地址填成 ftp://x：字段旁常显那一句人话，配置不变", async ({ page }) => {
    const clean = watchForMistakes(page);
    await openSettingsAsAdmin(page);
    const before = (await readStatus(page)).config;
    await urlField(page).fill("ftp://x");
    await saveButton(page).click();
    await expect(
      panel(page).getByText("地址要是 http 或 https 开头的完整地址，不带账号口令、查询串和 #"),
    ).toBeVisible({ timeout: 15_000 });
    await expect(urlField(page)).toHaveAttribute("aria-invalid", "true");
    // 400 的几条全挨到字段旁了，块里不再多画一条空的错误条。
    await expect(panel(page).getByText("保存没有成")).toHaveCount(0);
    expect((await readStatus(page)).config).toEqual(before);
    await shot(page, "insp-07-bad-url");
    // 服务器说的那句红字，人改对之后就撤（审查 D-03）：地址改回去红字就走；越界的超时也一样。
    await expectFieldNotesClearOnEdit(page, before);
    clean();
  });

  test("非管理员：侧栏没有「设置」，直接敲地址是挡板卡，不发安检的请求", async ({ page }) => {
    const clean = watchForMistakes(page);
    const asked: string[] = [];
    page.on("request", (request) => asked.push(request.url()));
    // 只登录、只断言他什么都看不见（并行隔离规矩）。
    await signIn(page, ACCOUNTS.other);
    await expect(page.getByRole("link", { name: "设置", exact: true })).toHaveCount(0);
    await page.goto("/settings");
    await expect(page.getByText("需要管理员")).toBeVisible({ timeout: 15_000 });
    await expect(panel(page)).toHaveCount(0);
    await expect(closeGate(page)).toHaveCount(0);
    await expect(records(page)).toHaveCount(0);
    expect(asked.filter((url) => url.includes("/api/v1/inspection"))).toEqual([]);
    clean();
  });

  test("窄窗口：四块都能用，三个输入框各占一整行、保存折到表单下面", async ({ page }) => {
    const clean = watchForMistakes(page);
    await page.setViewportSize({ width: 430, height: 760 });
    await openSettingsAsAdmin(page);
    await expectFitsHorizontally(page);
    const fields = [urlField(page), timeoutField(page), thresholdField(page)];
    for (const field of fields) await expect(field).toBeVisible();
    await expect(closeGate(page)).toBeVisible();
    await expect(modelSwitch(page)).toBeVisible();
    await expect(selftestButton(page)).toBeVisible();
    await expect(records(page).locator("li").first()).toBeVisible();
    // 三个输入框一样宽，各占一整行；保存按钮在地址框下面。
    const [widths, [urlBox, saveBox]] = await Promise.all([
      Promise.all(fields.map((field) => field.evaluate((el) => el.getBoundingClientRect().width))),
      Promise.all([urlField(page).boundingBox(), saveButton(page).boundingBox()]),
    ]);
    expect(Math.max(...widths) - Math.min(...widths)).toBeLessThanOrEqual(1);
    expect(saveBox?.y ?? 0).toBeGreaterThanOrEqual((urlBox?.y ?? 0) + (urlBox?.height ?? 0));
    // 一屏放不下四块：每一块滚到位各截一张。
    await narrowShots(page);
    // 窄窗口里照样能自检、能保存。
    await selftestButton(page).click();
    await expect(panel(page).getByText("自检通过：假密钥已脱敏，正常讨论未误杀")).toBeVisible({
      timeout: 15_000,
    });
    await thresholdField(page).fill("0.75");
    await saveButton(page).click();
    await expect(statusLine(page).getByText("疑似线 0.75", { exact: true })).toBeVisible({
      timeout: 15_000,
    });
    await expectFitsHorizontally(page);
    clean();
  });

  test.afterAll(async ({ browser }) => {
    // 还原公共状态。放在 afterAll 而不是最后一条用例：串行的一组里前面红了后面不跑，收尾却一定要做。
    try {
      await withAdmin(browser, restoreDefaultConfig);
    } finally {
      await closeMate();
    }
  });
});
