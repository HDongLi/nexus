// Deleting a chat slot and what discarding a sandbox does to the session list, the way a colleague
// does it (spec A-79, A-72 as amended on 2026-12-01, A-75 to A-77; task T-0066): the selected chat slot
// has "删除" in the header; one click arms it and nothing happens; a click after the 8-second window
// only starts over; the second click inside the window removes it from the list and the selection falls
// back to the main session — and it is only put away, the record is still there to read by id. The main
// session and a sandbox's session have no such button. The plain "废弃" is the same kind of button as
// "合入" and turns danger-coloured when armed; two clicks discard the sandbox and its session leaves the
// list too. The header's two-step buttons start over when the selection changes to another session. And
// not once a native dialog.
//
// Idempotence (same as the queue spec): the serial group is retried as a whole and a retry does not
// reset the backend, so every attempt gets its own project (sessions-kit.ts openOwnSessions).
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  cardOf,
  createSandbox,
  openOwnSessions,
  readSession,
  readSessions,
  removeArmed,
  removeButton,
  sessionList,
  sessionNamed,
} from "./sessions-kit.ts";
import { signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

/** 这一轮尝试的标记：聊天位和沙盒的名字带着它，只由字母、数字、短横线组成（A-11 的规则）。 */
const stamp = Date.now().toString(36);

/** 清单里的主会话那一行（名字固定是「主会话」）。 */
const mainRow = (page: Page) => sessionList(page).getByRole("button", { name: /主会话/ });

/** 一个按钮此刻的样子：顶边的宽和色、底色、字色（计算样式）。 */
async function lookOf(
  button: Locator,
): Promise<{ border: string; background: string; color: string }> {
  return button.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      border: `${style.borderTopWidth} ${style.borderTopColor}`,
      background: style.backgroundColor,
      color: style.color,
    };
  });
}

/**
 * destructive 令牌换算成计算样式的写法：令牌在 ui-kit 的 styles.css 里是十六进制，计算样式是 rgb()。
 * 按页面此刻的主题取，测试里不写死颜色的值。
 */
async function destructiveRgb(page: Page): Promise<string> {
  const token = await page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue("--destructive").trim(),
  );
  const digits = token.replace(/^#/, "");
  const full = digits.length === 3 ? [...digits].map((digit) => digit + digit).join("") : digits;
  const value = Number.parseInt(full, 16);
  if (full.length !== 6 || Number.isNaN(value))
    throw new Error(`destructive 令牌不是十六进制：${token}`);
  return `rgb(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255})`;
}

test.describe.serial("会话页：删掉聊天位、废弃沙盒之后清单跟上", () => {
  test("选中的聊天位头部有「删除」：第一下之后过了 8 秒再点只是重新开始；两下之后清单里没有它、选中回到主会话（A-79、A-72）", async ({
    page,
  }, testInfo) => {
    test.setTimeout(90_000);
    const clean = watchForMistakes(page);
    await signIn(page);
    const projectId = await openOwnSessions(page, testInfo);
    const remove = removeButton(page);
    const armed = removeArmed(page);

    // 主会话自动建出来并选中（A-74）；它头上没有「删除」：主会话每个工程恰有一个，不收起（A-75）。
    await expect(page.getByText("已就绪，发第一条消息开始。")).toBeVisible({ timeout: 15_000 });
    await expect(mainRow(page)).toHaveAttribute("aria-current", "true");
    await expect(remove).toHaveCount(0);

    // 建一个聊天位：建成后页面选中它，头部才出现「删除」。
    const chatName = `slot-${stamp}-${String(testInfo.retry)}`;
    await page.getByRole("button", { name: "新建聊天位" }).click();
    const dialog = page.getByRole("dialog", { name: "新建聊天位" });
    await dialog.getByLabel("名字", { exact: true }).fill(chatName);
    await dialog.getByRole("button", { name: "创建" }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });
    const row = sessionList(page).getByRole("button", { name: new RegExp(chatName) });
    await expect(row).toHaveAttribute("aria-current", "true", { timeout: 15_000 });
    await expect(remove).toBeVisible();
    const chat = await sessionNamed(page, projectId, chatName);

    // 第一下：进入确认态，后果那一句在（悬停可见、读屏软件会念）；清单里还有它，什么都没发生。
    const armedAt = Date.now();
    await remove.click();
    await expect(armed).toHaveAttribute("title", "删除：从清单里删掉；对话记录平台还留着");
    await expect(remove).toHaveCount(0);
    await expect(row).toBeVisible();

    // 等它复原（等条件，不睡固定时长）。窗口是 8 秒（A-72 勘误，2026-12-01：原 3 秒，试用实弹量到 3.03 秒）：
    // 从第一下量到复原，退回 3 秒这里就红。时刻取自测试进程的墙钟，和浏览器的计时器不是一个钟，留一点余量。
    await expect(remove).toBeVisible({ timeout: 15_000 });
    expect(Date.now() - armedAt).toBeGreaterThanOrEqual(7_900);
    await expect(armed).toHaveCount(0);
    await expect(row).toBeVisible();

    // 过了窗口再点：按钮已经复原，这一下是重新开始、不是确认——它又进了确认态，清单里还有它。
    await remove.click();
    await expect(armed).toBeVisible();
    await expect(row).toBeVisible();

    // 窗口内的第二下才是真的删：清单里没有它，选中回到主会话，主会话头上还是没有「删除」。
    await armed.click();
    await expect(row).toHaveCount(0, { timeout: 15_000 });
    await expect(mainRow(page)).toHaveAttribute("aria-current", "true");
    await expect(remove).toHaveCount(0);

    // 页面上的「删除」是收起（A-75）：记录还在，按编号读得到、带着收起的时刻；清单接口不再回它（A-76）。
    expect((await readSession(page, projectId, chat.id)).session.archivedAt).not.toBe("");
    expect((await readSessions(page, projectId)).some((session) => session.id === chat.id)).toBe(
      false,
    );
    clean();
  });

  test("沙盒会话头上没有「删除」；平时的「废弃」和「合入」是同一种按钮、确认态是危险色；两下废弃之后清单里不再有它的会话（A-77、A-79）", async ({
    page,
  }, testInfo) => {
    test.setTimeout(90_000);
    const clean = watchForMistakes(page);
    await signIn(page);
    const projectId = await openOwnSessions(page, testInfo);
    const task = `gone-box-${stamp}-${String(testInfo.retry)}`;

    await createSandbox(page, task);
    // 它的会话在清单里；点开它：头部没有「删除」——沙盒会话跟着沙盒走（A-77），要清掉就废弃沙盒。
    const row = sessionList(page).getByRole("button", { name: new RegExp(task) });
    await expect(row).toBeVisible({ timeout: 15_000 });
    await row.click();
    await expect(row).toHaveAttribute("aria-current", "true");
    await expect(removeButton(page)).toHaveCount(0);
    const session = await sessionNamed(page, projectId, task);

    // 平时的「废弃」和「合入」是同一种按钮（A-79：试用实弹说它是浅色小字、看不出是按钮）：
    // 顶边、底色、字色逐项相同，而且有边（从前的 ghost 没有边）。鼠标挪开：悬停底色不参与比较。
    const card = cardOf(page, task);
    const merge = card.getByRole("button", { name: "合入", exact: true });
    const discard = card.getByRole("button", { name: "废弃", exact: true });
    await page.mouse.move(0, 0);
    const plain = await lookOf(discard);
    expect(plain).toEqual(await lookOf(merge));
    expect(plain.border).toMatch(/^1px /);

    // 确认态是危险色（按钮自己换成 destructive 变体）：底色就是页面此刻的 destructive 令牌。
    await discard.click();
    const armedDiscard = card.getByRole("button", { name: /^再点一次废弃/ });
    await expect(armedDiscard).toBeVisible();
    await page.mouse.move(0, 0);
    await expect(armedDiscard).toHaveCSS("background-color", await destructiveRgb(page));

    // 两下废弃：卡出列，清单里它的会话也没了（A-57 勘误、A-77），选中回到主会话。
    await armedDiscard.click();
    await expect(card).toHaveCount(0, { timeout: 60_000 });
    await expect(row).toHaveCount(0, { timeout: 15_000 });
    await expect(mainRow(page)).toHaveAttribute("aria-current", "true");
    // 只是收起：记录还在，按编号读得到、带着收起的时刻。
    expect((await readSession(page, projectId, session.id)).session.archivedAt).not.toBe("");
    clean();
  });

  test("头部的两步确认不跟着换会话走：在聊天位上点了「重置会话」第一下再切到主会话，按钮是复原的（A-72）", async ({
    page,
  }, testInfo) => {
    test.setTimeout(60_000);
    const clean = watchForMistakes(page);
    await signIn(page);
    await openOwnSessions(page, testInfo);
    const chatName = `arm-${stamp}-${String(testInfo.retry)}`;
    await page.getByRole("button", { name: "新建聊天位" }).click();
    const dialog = page.getByRole("dialog", { name: "新建聊天位" });
    await dialog.getByLabel("名字", { exact: true }).fill(chatName);
    await dialog.getByRole("button", { name: "创建" }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });
    const row = sessionList(page).getByRole("button", { name: new RegExp(chatName) });
    await expect(row).toHaveAttribute("aria-current", "true", { timeout: 15_000 });

    // 第一下：进入确认态（停着的聊天位头上有「启动」「重置会话」，重置是两步确认）；什么都没发生。
    const armed = page.getByRole("button", { name: /^再点一次确认/ });
    await page.getByRole("button", { name: "重置会话", exact: true }).click();
    await expect(armed).toBeVisible();

    // 切到主会话：头部这一排按钮重新来——是平时的「重置会话」，不是确认态。
    // 2026-12-01 T-0066 审查补的：这一排以前只按动作做键，确认态会跟到另一段会话头上，第二下就落在它身上；
    // 窗口从 3 秒改成 8 秒之后更容易这样误点。
    await mainRow(page).click();
    await expect(mainRow(page)).toHaveAttribute("aria-current", "true");
    await expect(armed).toHaveCount(0);
    await expect(page.getByRole("button", { name: "重置会话", exact: true })).toBeVisible();
    clean();
  });
});
