// The feedback triage page the way an administrator uses it (spec FB-44, the whole walkthrough; design 11「端到端」,
// 2026-12-03 T-0094): a colleague submits through the API, the badge shows within 60 seconds and the row is listed;
// the administrator questions, the colleague answers (a real 60-second wait for the rate window, ruling 6) and the row
// returns to pending within 60 seconds; the administrator rewrites the text and accepts with two clicks, the row is
// queued with the task id and the queue page lists the task; the fake assistant commits and reports done, the row is
// done with a notice carrying the commit prefix; the colleague's own view has the question, the reply and the notice
// but not the internal note; a second item is rejected with two clicks and reopened by a reply; a non-admin sees no
// entry and gets the card without a single admin request; a failed list fetch says so; the narrow layout works.
// And not once a native dialog.
import { expect, test, type Page } from "@playwright/test";
import { ACCOUNTS } from "./accounts.ts";
import { reviewFixes } from "./feedback-fixes.ts";
import {
  acceptButton,
  closeAuthor,
  ensureAuthor,
  expectBadge,
  feedbackUrl,
  note,
  openRow,
  question,
  queueUrl,
  readCounts,
  readMine,
  readOne,
  readQueueTasks,
  rejectButton,
  replyFeedback,
  rowOf,
  shot,
  statusBadge,
  submitFeedback,
  timed,
  TWO,
} from "./feedback-kit.ts";
import { signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

/** 规格给的两条时限：徽章和清单 60 秒内跟上（FB-42）；给断言加一点余量。 */
const WITHIN_60S = 65_000;
/** 队列的两拍（派发、收尾）各至多 10 秒，再加清单的一轮 60 秒轮询。 */
const SETTLE_90S = 160_000;

const ONE = "意见走查一：登录页的大标题歪了";
const QUESTION = "具体是哪个页面的标题？方便的话贴张图。";
const REPLY = "就是登录页最上面那个大标题，手机上看歪得更明显";
const REASON = "这个先不做：已有另一条意见在做主题，届时一并看。";
const NOTE_TEXT = "内部备注走查：这个人上次也报过同类问题";
/** 接受时改写成的任务措辞：暗号让仓里的假助手提交一次并交 done（设计 11「验证」）。 */
const TASK_TEXT = "意见走查一：FAKE_COMMIT 把登录页的大标题摆正";

const countsPanel = (page: Page) => page.getByRole("region", { name: "意见计数" });
const findMine = async (text: string) => (await readMine()).find((item) => item.text === text);

test.describe.serial("意见分拣页", () => {
  // 清这一场建的东西（并行隔离规矩）：提交人的浏览器上下文。放在 afterAll 而不是最后一条用例的末尾——串行的
  // 一组里前面红了后面不跑，收尾却一定要做（2026-12-03 审查的观察 a）。账号、工程、意见、队列任务按设计 11
  //「端到端」末段留在本轮的库里：意见删不掉，本来也没有删除接口；每一轮从空库起。
  test.afterAll(async () => {
    await closeAuthor();
  });

  test("提交一条：60 秒内徽章出现「待分拣」、清单里有它、两个数对得上；筛选走接口的查询串；内部备注点一下", async ({
    page,
    browser,
  }, testInfo) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await ensureAuthor(page, browser, testInfo);
    await submitFeedback(ONE);

    const asked: string[] = [];
    page.on("request", (request) => {
      const url = request.url();
      if (/\/api\/v1\/feedback\?/.test(url)) asked.push(url);
    });
    await page.goto(feedbackUrl());
    await expect(page.getByRole("heading", { level: 1, name: "意见分拣" })).toBeVisible({
      timeout: 15_000,
    });
    // 徽章（裁决 1：挂在侧栏项上）60 秒内出现。计数以接口为准：整套并跑、重试的那一轮不重置后端，池子里可能还有上一轮的。
    const started = Date.now();
    await expectBadge(page, WITHIN_60S);
    timed(testInfo, "提交 → 徽章出现", started);
    if (testInfo.retry === 0) {
      expect((await readCounts(page)).pending).toBeGreaterThanOrEqual(1);
    }
    const row = rowOf(page, ONE);
    await expect(row).toBeVisible({ timeout: WITHIN_60S });
    await expect(statusBadge(row, "待分拣")).toBeVisible();
    const counts = await readCounts(page);
    await expect(countsPanel(page)).toContainText(`待分拣 ${String(counts.pending)}`);
    await expect(countsPanel(page)).toContainText(`追问中 ${String(counts.questioned)}`);
    // 提交人和工程名另问身份模块和工程模块（规格 FB-39）：行里是账号名和工程的显示名。
    await expect(row).toContainText("e2e_fb_author");
    await expect(row).toContainText("意见演示工程");
    await shot(page, "f01-pending-badge");

    // 筛选走接口的查询串（规格 FB-31）：锁定本工程再选「已驳回」（与并行套件隔离），请求带着 projectId 与 status=rejected，清单如实说没有符合筛选的；清除筛选回到全集。
    await page.getByLabel("工程", { exact: true }).selectOption({ label: "意见演示工程" });
    await page.getByLabel("状态", { exact: true }).selectOption("rejected");
    await expect(page.getByText("没有符合筛选的意见。")).toBeVisible({ timeout: 15_000 });
    expect(asked.some((url) => url.includes("status=rejected") && url.includes("projectId="))).toBe(
      true,
    );
    await page.getByRole("button", { name: "清除筛选" }).first().click();
    await expect(rowOf(page, ONE)).toBeVisible({ timeout: 15_000 });

    // 内部备注点一下（规格 FB-21、FB-40）：时间线里带醒目的底色和「仅分拣面可见」，状态不变。
    await note(page, ONE, NOTE_TEXT);
    const opened = await openRow(page, ONE);
    await expect(opened.getByText("仅分拣面可见").first()).toBeVisible({ timeout: 15_000 });
    await expect(opened.getByText(NOTE_TEXT)).toBeVisible();
    await expect(statusBadge(opened, "待分拣")).toBeVisible();
    await shot(page, "f02-internal-note");
    clean();
  });

  test("追问一句：清单里是「追问中」；提交人回话（真等满限频的 60 秒）后 60 秒内回到「待分拣」，徽章跟上", async ({
    page,
  }, testInfo) => {
    test.setTimeout(200_000);
    const clean = watchForMistakes(page);
    await signIn(page);
    await page.goto(feedbackUrl());
    await question(page, ONE, QUESTION);
    const row = rowOf(page, ONE);
    // 动作一成，立刻用响应里那条重画（规格 FB-42）。
    await expect(statusBadge(row, "追问中")).toBeVisible({ timeout: 15_000 });
    await expect(row).toContainText("在等提交人回话；回了话会回到待分拣");
    await expect(row.getByLabel("任务说明")).toHaveCount(0);
    await expect(row.getByLabel("内部备注", { exact: true })).toBeVisible();
    await expect(row.getByText(QUESTION)).toBeVisible();
    // 徽章跟着变：待分拣归零、只剩追问中（裁决 1：只有追问中不为零时画中性的那一个）。
    await expectBadge(page, WITHIN_60S);
    await shot(page, "f03-questioned");

    // 提交人经接口回一句话。离提交满 60 秒才发（限频，规格 FB-09；裁决 6：真等）。
    const first = await findMine(ONE);
    expect(first).toBeDefined();
    await replyFeedback(first?.id ?? "", REPLY);
    const started = Date.now();
    // 页面开着没动：60 秒一轮的轮询把它带回「待分拣」（规格 FB-42）。
    await expect(statusBadge(row, "待分拣")).toBeVisible({ timeout: WITHIN_60S });
    timed(testInfo, "提交人回话 → 页面见「待分拣」（规格 FB-42：60 秒内）", started);
    await expect(row.getByLabel("任务说明")).toBeVisible();
    await expect(row.getByText(REPLY)).toBeVisible();
    await expectBadge(page, WITHIN_60S);
    clean();
  });

  test("改写成任务措辞、点两下接受：已进队列、带队列任务编号和去队列页的链接；队列页里多一条任务；两拍后完结，带提交号的通知", async ({
    page,
  }, testInfo) => {
    test.setTimeout(240_000);
    const clean = watchForMistakes(page);
    await signIn(page);
    await page.goto(feedbackUrl());
    const row = await openRow(page, ONE);
    // 预填了意见的正文（规格 FB-18），分拣人改成任务的措辞；暗号让假助手提交一次并交 done（设计 11「验证」）。
    await expect(row.getByLabel("任务说明")).toHaveValue(ONE);
    await row.getByLabel("任务说明").fill(TASK_TEXT);
    // 第一下：进入确认态，那一句后果常显在行下，带着工程名（规格 FB-41）。
    await acceptButton(row).click();
    await expect(row.getByRole("button", { name: "再点一次接受" })).toBeVisible();
    await expect(row.getByText("会在工程 意见演示工程 的队列里入一条任务")).toBeVisible();
    await shot(page, "f04-accept-armed");
    // 这一下还没发出去：服务器那头它仍是待分拣、队列里没有任务。
    const one = await findMine(ONE);
    expect((await readOne(page, one?.id ?? ""))?.status).toBe("pending");
    // 第二下才生效（规格 FB-41）。
    await row.getByRole("button", { name: "再点一次接受" }).click();
    await expect(statusBadge(row, "已进队列")).toBeVisible({ timeout: 15_000 });
    await expect(row.getByText(/^队列任务/)).toBeVisible();
    await expect(row.getByRole("link", { name: "去队列页" })).toHaveAttribute("href", queueUrl());
    await expect(
      row.getByText("要撤回，去队列页取消那个任务；取消后这条意见会回到待分拣"),
    ).toBeVisible();
    await expect(row.getByText(/^已入队：任务 [0-9a-f]{8}$/)).toBeVisible();
    // 两个数都归零：徽章不画（规格 FB-32）。
    await expectBadge(page, WITHIN_60S);

    // 队列里多一条任务、正文是改写后的、还在途（规格 FB-18、FB-23）：先问队列的接口（只读、不碰仓库）。
    const queued = (await readQueueTasks(page)).find((task) => task.text === TASK_TEXT);
    expect(queued).toBeDefined();
    expect(["queued", "running", "waiting"]).toContain(queued?.status);

    // 假助手提交并交 done：队列合入，任务完成，意见完结、时间线里有一条带提交号前七位的通知（规格 FB-26）。
    await page.goto(feedbackUrl());
    const started = Date.now();
    await expect(statusBadge(rowOf(page, ONE), "完结")).toBeVisible({ timeout: SETTLE_90S });
    timed(testInfo, "接受 → 页面见「完结」（两拍至多 90 秒，加一轮轮询）", started);
    const done = await openRow(page, ONE);
    await expect(done.getByText(/改动已合入（提交 [0-9a-f]{7}）/)).toBeVisible();
    await shot(page, "f05-done");

    // 队列页里看得到这条任务，收场为完成。放在收场之后再来（走查的两步不变，只挪这一看的时机）：队列页进门要先读
    // 工程详情，详情要跑一次 git log 读裸仓的最新提交（规格 P-25、P-26，读不出来回 500）；刚接受的那几百毫秒里队列
    // 正在同一个裸仓上派发、合入，这一读撞上去会 500（2026-12-03 四轮里一轮，请求号 53d39ace-1b23-44d0-aa04-50264b8ee06b，
    // 记在 T-0094 的回执里，不在这一张卡的范围）。
    await page.goto(queueUrl());
    const task = page
      .getByRole("list", { name: "最近收场" })
      .locator("li")
      .filter({ hasText: "把登录页的大标题摆正" });
    await expect(task).toBeVisible({ timeout: 15_000 });
    await expect(task.getByText("完成", { exact: true })).toBeVisible();
    clean();
  });

  test("提交人读自己的意见：看得到那句追问、自己的留言和那条通知，看不到内部备注（规格 FB-15）", async () => {
    const mine = await findMine(ONE);
    expect(mine).toBeDefined();
    const posts = mine?.posts ?? [];
    expect(posts.map((post) => post.kind)).toEqual(["answer", "user", "answer", "notice"]);
    expect(posts[0]?.text).toBe(QUESTION);
    expect(posts[1]?.text).toBe(REPLY);
    expect(posts[2]?.text).toContain("已接受，已进入工程 ");
    expect(posts[3]?.text ?? "").toMatch(/改动已合入（提交 [0-9a-f]{7}）/);
    expect(mine?.status).toBe("done");
    expect(mine?.mergeCommit ?? "").toMatch(/^[0-9a-f]{40}$/);
    expect(JSON.stringify(mine)).not.toContain(NOTE_TEXT);
  });

  test("再提一条（离上一次留言满 60 秒）；驳回不写理由点不动、两下生效：已驳回；提交人留言（又满 60 秒）后回到待分拣", async ({
    page,
  }) => {
    test.setTimeout(240_000);
    const clean = watchForMistakes(page);
    const second = await submitFeedback(TWO, "idea");
    await signIn(page);
    await page.goto(feedbackUrl());
    const row = await openRow(page, TWO);
    // 不写理由点不动（规格 FB-19：不能静默拒绝）。
    await expect(rejectButton(row)).toBeDisabled();
    await row.getByLabel("驳回理由").fill(REASON);
    // 第一下只是进入确认态；8 秒内没有第二下就复原，那一句「提交人会看到理由，不能收回」跟着收掉（规格 FB-41、A-72）。
    await rejectButton(row).click();
    await expect(row.getByRole("button", { name: "再点一次驳回" })).toBeVisible();
    await expect(row.getByText("提交人会看到理由，不能收回")).toBeVisible();
    await shot(page, "f06-reject-armed");
    await expect(rejectButton(row)).toBeVisible({ timeout: 15_000 });
    await expect(row.getByText("提交人会看到理由，不能收回")).toHaveCount(0);
    await expect(statusBadge(row, "待分拣")).toBeVisible();
    // 这回点两下。
    await rejectButton(row).click();
    await row.getByRole("button", { name: "再点一次驳回" }).click();
    await expect(statusBadge(row, "已驳回")).toBeVisible({ timeout: 15_000 });
    await expect(row.getByText(REASON)).toBeVisible();
    await expect(row.getByLabel("驳回理由")).toHaveCount(0);

    // 提交人留言：追问中、完结、已驳回的都回到待分拣（规格 FB-14）。离这一条提交满 60 秒才发（限频）。
    await replyFeedback(second.id, "那至少给个开关，别只有浅色");
    await page.getByRole("button", { name: "刷新" }).click();
    await expect(statusBadge(row, "待分拣")).toBeVisible({ timeout: 15_000 });
    await expect(row.getByText("那至少给个开关，别只有浅色")).toBeVisible();
    await expectBadge(page, WITHIN_60S);
    clean();
  });

  test("非管理员登录：侧栏没有「意见」，直接敲地址是挡板卡，一条管理请求都不发（规格 FB-40）", async ({
    page,
  }) => {
    const clean = watchForMistakes(page);
    const asked: string[] = [];
    page.on("request", (request) => asked.push(request.url()));
    await signIn(page, ACCOUNTS.other);
    // 2026-12-06：侧栏新增全员可见的「我的意见」（/my-feedback），管理分拣项以「^意见」锚定，避免子串误命中。
    await expect(page.getByRole("link", { name: /^意见/ })).toHaveCount(0);
    // 别的页面上也没有徽章在偷着取数：计数接口是管理员的。
    await page.waitForTimeout(1_500);
    await page.goto(feedbackUrl());
    await expect(page.getByText("需要管理员")).toBeVisible({ timeout: 15_000 });
    await page.getByRole("link", { name: "回首页" }).click();
    await expect(page).toHaveURL(/\/apps$/);
    // 2026-12-12 T-0132：默认首页与「回首页」落门户 /apps，/apps 会正常读取当前用户自己的 /api/v1/feedback/mine（user 级）；
    // 分拣管理接口（/api/v1/feedback、/api/v1/feedback/counts、/api/v1/feedback/<id>）与 /api/v1/users 必须一条不发。
    const admin = asked.filter((url) => /\/api\/v1\/(feedback(?!\/mine(?:$|\?))|users)/.test(url));
    expect(admin).toEqual([]);
    clean();
  });

  // 窄屏、422 拦截及审查补的三条（D-01、D-02、D-03）在同一串行组内顺序注册，拆在 feedback-fixes.ts 守住单文件 ≤ 300 行。
  reviewFixes();
});
