// The queue page the way a colleague uses it (spec Q-56 to Q-60, the whole walkthrough): enqueue a
// task, it is queued at once and running within seconds, the sessions page shows the sandbox the
// queue opened, the fake assistant commits and reports done, the task completes and the project
// detail shows the merge commit. Enqueue another, the fake assistant reports blocked with an ask:
// the task waits for a person and the page lists the report and the ask; answer in the session,
// the task is running again; the assistant commits and reports done: complete. Enqueue a third and
// cancel it with two clicks (the first click can lapse). An outsider gets a 404. And not once a
// native dialog.
//
// Idempotence (2026-11-29, CI is Linux and retries once without resetting the backend): a serial
// group is retried as a whole, so every attempt creates its own project, named after the retry
// count. A project runs one task at a time, and the tasks an earlier attempt left behind would
// hold the retried ones in the queue; a fresh project starts from an empty queue.
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { ACCOUNTS } from "./accounts.ts";
import {
  enqueue,
  flow,
  readSandboxes,
  readTasks,
  sandboxName,
  sandboxPanel,
  send,
  sessionList,
  shot,
  taskRow,
  timed,
  type SandboxRow,
  type TaskRow,
} from "./queue-kit.ts";
import { signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

const stamp = Date.now().toString(36);
let projectId = "";

const queueUrl = (): string => `/projects/${projectId}/queue`;
const sessionsUrl = (session?: string): string =>
  `/sessions/${projectId}${session === undefined ? "" : `?session=${session}`}`;
const projectUrl = (): string => `/projects/${projectId}`;

/** 工程详情里「最新提交」的标题那一格。 */
const latestSubject = (page: Page) => page.locator('dt:has-text("标题") + dd');

/** 建这一轮自己的工程并打开它的队列页；上一次尝试留下的同名工程直接复用（重试不重置后端数据）。 */
async function openOwnQueue(page: Page, testInfo: TestInfo): Promise<void> {
  const slug = `e2e-queue-${stamp}-${String(testInfo.retry)}`;
  const displayName = `队列演示工程 ${String(testInfo.retry)}`;
  await page.goto("/projects");
  const rows = page.getByRole("list", { name: "工程清单" }).locator("li");
  if ((await rows.filter({ hasText: slug }).count()) === 0) {
    await page.getByRole("button", { name: "新建工程" }).first().click();
    const dialog = page.getByRole("dialog", { name: "新建工程" });
    await dialog.getByLabel("短名", { exact: true }).fill(slug);
    await dialog.getByLabel("显示名", { exact: true }).fill(displayName);
    await dialog.getByRole("button", { name: "创建" }).click();
    await expect(dialog).toBeHidden({ timeout: 30_000 });
  } else {
    testInfo.annotations.push({ type: "retry", description: "复用上一次留下的工程" });
  }
  await rows.filter({ hasText: slug }).first().click();
  await page.waitForURL(/\/projects\/[0-9a-f-]{36}$/);
  const found = /\/projects\/([0-9a-f-]{36})/.exec(page.url());
  const id = found?.[1];
  if (id === undefined) throw new Error("工程详情的地址里没有工程编号");
  projectId = id;
  await page.goto(queueUrl());
  await expect(page.getByRole("heading", { level: 1, name: /^任务队列 · / })).toBeVisible({
    timeout: 15_000,
  });
}

/** 清单里说明带着这几个字的那一条；找不到是走查本身错了，直接说清是哪一条。 */
async function taskWith(page: Page, needle: string): Promise<TaskRow> {
  const task = (await readTasks(page, projectId)).find((row) => row.text.includes(needle));
  if (task === undefined) throw new Error(`任务清单里没有「${needle}」`);
  return task;
}

/** 这一条任务用的沙盒（会话编号、任务名都在上面）：「去会话里回话」要对的就是它。 */
async function sandboxOfTask(page: Page, needle: string): Promise<SandboxRow> {
  const task = await taskWith(page, needle);
  const box = (await readSandboxes(page, projectId)).find((row) => row.id === task.sandboxId);
  if (box === undefined) throw new Error(`沙盒清单里没有「${needle}」的沙盒`);
  return box;
}

test.describe.serial("队列页", () => {
  test("进页面：标题带工程名，空队列如实说还没有；会话页的沙盒面板有去队列页的入口", async ({
    page,
  }, testInfo) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await openOwnQueue(page, testInfo);
    await expect(
      page.getByText("还没有在途的任务。在下面的框里写一段说明，入队第一条。"),
    ).toBeVisible();
    await expect(page.getByText("最近没有收场的任务。")).toBeVisible();
    await expect(page.getByLabel("任务说明")).toBeVisible();
    await shot(page, "01-queue-empty");

    // 768 像素以下也要能用（AGENTS.md「界面怎么写」）：导航收进抽屉、三块竖着排，入队的三样还都在。
    await page.setViewportSize({ width: 430, height: 860 });
    await expect(page.getByRole("button", { name: "入队", exact: true })).toBeVisible();
    await expect(page.getByLabel("任务说明")).toBeVisible();
    await expect(page.getByLabel("优先级")).toBeVisible();
    await expect(page.getByRole("link", { name: "回会话页" })).toBeVisible();
    // 抽屉收回去有一段过渡：等它整个出了屏再截图（等条件，不睡固定时长），别拍在半路。
    await expect
      .poll(async () => (await page.locator("aside").first().boundingBox())?.x ?? 0, {
        timeout: 10_000,
      })
      .toBeLessThanOrEqual(-240);
    await shot(page, "07-queue-narrow");
    await page.setViewportSize({ width: 1280, height: 720 });

    // 入口两头都有：队列页回会话页，会话页沙盒面板的标题行去队列页。
    await page.getByRole("link", { name: "回会话页" }).click();
    await page.waitForURL(new RegExp(`/sessions/${projectId}`));
    const entry = sandboxPanel(page).getByRole("link", { name: "任务队列" });
    await expect(entry).toBeVisible({ timeout: 15_000 });
    await shot(page, "06-sessions-entry");
    await entry.click();
    await expect(page).toHaveURL(new RegExp(`/projects/${projectId}/queue$`));
    clean();
  });

  test("入队一条：立刻在排队里，10 秒内在跑；会话页多出队列建的沙盒；完成后工程详情是那条合并提交，沙盒不在役", async ({
    page,
  }, testInfo) => {
    test.setTimeout(180_000);
    const clean = watchForMistakes(page);
    await signIn(page);
    await page.goto(queueUrl());
    const row = taskRow(page, "队列走查一");

    // Q-59：201 带回的那条直接画出来，不等下一次刷新。
    const started = Date.now();
    await enqueue(page, "队列走查一：FAKE_COMMIT 把活做完");
    await expect(row.getByText("排队", { exact: true })).toBeVisible({ timeout: 15_000 });
    timed(testInfo, "入队 → 页面见「排队」", started);
    // Q-60：10 秒内在跑。页面每 5 秒对一次（Q-59），所以给规格的 10 秒加一轮轮询的余量。
    await expect(row.getByText("在跑", { exact: true })).toBeVisible({ timeout: 20_000 });
    timed(testInfo, "入队 → 页面见「在跑」（规格 Q-60：10 秒内在跑）", started);
    await shot(page, "02-queue-running");

    // 会话页的沙盒面板里多出一个队列建的沙盒（名字带固定的 task- 前缀，Q-19）。
    const nameA = sandboxName((await taskWith(page, "队列走查一")).id);
    await page.goto(sessionsUrl());
    await expect(sandboxPanel(page).locator("li").filter({ hasText: nameA })).toBeVisible({
      timeout: 30_000,
    });

    // 假助手提交一次、交一份 done：队列合入，任务完成（收尾在下一拍，10 秒一轮）。
    await page.goto(queueUrl());
    await expect(row.getByText("完成", { exact: true })).toBeVisible({ timeout: 60_000 });
    timed(testInfo, "入队 → 页面见「完成」", started);

    // 工程详情的最新提交就是那条合并提交（modules/sessions/merge.ts 的标题）。
    await page.goto(projectUrl());
    await expect(latestSubject(page)).toContainText("合入任务沙盒", { timeout: 15_000 });
    await expect(latestSubject(page)).toContainText(nameA);

    // 沙盒不在役：合入即收场，在役数归零。
    await page.goto(sessionsUrl());
    await expect(sandboxPanel(page).getByText("在役 0 · 配额 2")).toBeVisible({ timeout: 30_000 });
    clean();
  });

  test("说明里带凭据样式的内容：入队的是脱敏版，常显「已自动脱敏」；原样不出现在页面上（Q-09）", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const clean = watchForMistakes(page);
    await signIn(page);
    await page.goto(queueUrl());
    const secret = "ghp_0123456789abcdefghijklmn";
    // FAKE_ASK 单独出现＝假助手只交 done、不提交：这条自己会收场，不占着这个工程唯一的在跑位。
    await enqueue(page, `队列走查脱敏：FAKE_ASK 配置里的令牌 ${secret} 帮我看看`);
    const row = taskRow(page, "队列走查脱敏");
    // 框下面一句、行里一句：都常显。
    await expect(page.getByText("已自动脱敏 1 项").first()).toBeVisible({ timeout: 15_000 });
    await expect(row.getByText("[REDACTED:github-token]").first()).toBeVisible();
    // 画的是脱敏版；框已清空。整页哪里都没有原样。
    expect(await row.innerText()).not.toContain(secret);
    expect(await page.innerText("body")).not.toContain(secret);
    await expect(page.getByLabel("任务说明")).toHaveValue("");
    await shot(page, "05-queue-redacted");
    await expect(row.getByText("完成", { exact: true })).toBeVisible({ timeout: 60_000 });
    clean();
  });

  test("再入一条受阻的：等人，页面列出到要裁决的事；「去会话里回话」带着 session 参数预选对会话", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const clean = watchForMistakes(page);
    await signIn(page);
    await page.goto(queueUrl());
    await enqueue(page, "队列走查二：FAKE_BLOCKED FAKE_ASK 请裁决下一步");
    const row = taskRow(page, "队列走查二");
    // 回执到了之后下一拍才转等人（10 秒一轮），回执清单再跟一轮轮询。
    await expect(row.getByText("等人", { exact: true })).toBeVisible({ timeout: 60_000 });
    // 那份回执的 report 和 asks（Q-57）；标题是假助手写的那一件。
    await expect(row.getByText("受阻，需要人裁决。")).toBeVisible({ timeout: 30_000 });
    await expect(row.getByText("下一步怎么走")).toBeVisible();
    await expect(row.getByText("按原计划继续")).toBeVisible();
    await expect(row.getByText("换个思路重来")).toBeVisible();
    await shot(page, "03-queue-waiting-ruling");

    // 入口到会话页，带 session 参数：预选的就是这个沙盒的会话。
    const box = await sandboxOfTask(page, "队列走查二");
    await row.getByRole("link", { name: "去会话里回话" }).click();
    await expect(page).toHaveURL(new RegExp(`\\?session=${box.sessionId}$`));
    await expect(sessionList(page).locator('[aria-current="true"]')).toContainText(box.task, {
      timeout: 15_000,
    });
    clean();
  });

  test("到会话页回一句话：任务回到在跑；假助手再交 done：完成，收场的原因常显在行里", async ({
    page,
  }, testInfo) => {
    test.setTimeout(180_000);
    const clean = watchForMistakes(page);
    await signIn(page);
    const box = await sandboxOfTask(page, "队列走查二");
    const row = taskRow(page, "队列走查二");

    // 回一句不带暗号的话：假助手照旧回声——有真人条目、其后有代理条目，队列就把任务放回在跑（Q-32）。
    await page.goto(sessionsUrl(box.sessionId));
    await expect(sessionList(page).locator('[aria-current="true"]')).toContainText(box.task);
    await send(page, "收到，按原计划继续，先看一下现状");
    await expect(flow(page).getByText("收到，按原计划继续，先看一下现状")).toHaveCount(2, {
      timeout: 30_000,
    });
    await page.goto(queueUrl());
    await expect(row.getByText("在跑", { exact: true })).toBeVisible({ timeout: 30_000 });

    // 再回一句带暗号的：端到端里回执只能由假助手交，话里得带暗号它才交。这里带的是 FAKE_ASK（单独出现＝
    // 只交 done、不提交）：这一步验的是「分支上没有改动」那条收场路径，下面断言的也是它，合入那条路由
    // 第一条任务盖住。2026-11-30（T-0042）之前这里不得不绕开 FAKE_COMMIT：假助手的提交文件名按它自己
    // 进程里的计数起，fake-commit-1.txt 在第一条任务合入后已经在默认分支上，同名同内容再提交是
    // 「nothing to commit」，它交的是 failed。现在假助手没东西可提交时退一步交一个空提交，带 FAKE_COMMIT
    // 也走得通——同一个工程里第二条提交任务的用例在
    // apps/api/src/testing/sessions-fake-task-mode.integration.test.ts（提交、合入都验）。
    await page.goto(sessionsUrl(box.sessionId));
    await expect(sessionList(page).locator('[aria-current="true"]')).toContainText(box.task);
    await send(page, "FAKE_ASK 按原计划把活做完");
    await expect(
      flow(page)
        .getByText(/任务做完，分支上没有改动/)
        .first(),
    ).toBeVisible({ timeout: 30_000 });
    const started = Date.now();
    await page.goto(queueUrl());
    await expect(row.getByText("完成", { exact: true })).toBeVisible({ timeout: 60_000 });
    timed(testInfo, "假助手交 done → 页面见「完成」", started);
    // 收场的出处常显在行里（Q-57 的 reason）：分支上没有改动，按「代理报告做完」收场。
    await expect(row.getByText(/分支上没有改动/)).toBeVisible();

    // 默认分支没有动：工程详情的最新提交还是第一条任务的那条合并提交。
    await page.goto(projectUrl());
    await expect(latestSubject(page)).toContainText("合入任务沙盒", { timeout: 15_000 });
    await expect(latestSubject(page)).not.toContainText(box.task);
    clean();
  });

  test("再入一条：在跑之后点两下取消，已取消；第一下之后不点会自己复原；工程里没有在役的沙盒（Q-58）", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const clean = watchForMistakes(page);
    await signIn(page);
    await page.goto(queueUrl());
    // 不带暗号：假助手只回声、不交回执，任务稳稳在跑。
    await enqueue(page, "队列走查三：不带暗号，只会回声，一直占着在跑");
    const row = taskRow(page, "队列走查三");
    // 排队态一下就取消了，在跑才需要两下：先等它变成在跑。
    await expect(row.getByText("在跑", { exact: true })).toBeVisible({ timeout: 20_000 });
    // 在役的沙盒：这个任务自己的那一个。
    await page.goto(sessionsUrl());
    await expect(sandboxPanel(page).getByText("在役 1 · 配额 2")).toBeVisible({ timeout: 30_000 });
    await page.goto(queueUrl());
    await expect(row.getByText("在跑", { exact: true })).toBeVisible({ timeout: 15_000 });
    // 行里的操作是小号按钮，和沙盒面板里的一样高（32 像素那一档）。
    const cancelButton = row.getByRole("button", { name: "取消", exact: true });
    expect((await cancelButton.boundingBox())?.height ?? 99).toBeLessThanOrEqual(34);

    // 第一下：变成确认的字样（Q-58），个头不变。
    await cancelButton.click();
    const armedButton = row.getByRole("button", { name: "再点一次取消" });
    await expect(armedButton).toBeVisible();
    expect((await armedButton.boundingBox())?.height ?? 99).toBeLessThanOrEqual(34);
    await shot(page, "04-queue-confirm-first-click");
    // 3 秒内不点第二下就复原：等它复原（等条件，不睡固定时长）；任务还在跑，什么都没发生。
    await expect(row.getByRole("button", { name: "取消", exact: true })).toBeVisible({
      timeout: 10_000,
    });
    await expect(row.getByText("在跑", { exact: true })).toBeVisible();

    // 这回点两下。
    await row.getByRole("button", { name: "取消", exact: true }).click();
    await row.getByRole("button", { name: "再点一次取消" }).click();
    await expect(row.getByText("已取消", { exact: true })).toBeVisible({ timeout: 30_000 });
    // 收场的任务在「最近收场的」那块里，带着重试。
    await expect(
      page.getByRole("list", { name: "最近收场" }).locator("li").filter({ hasText: "队列走查三" }),
    ).toBeVisible();
    await expect(row.getByRole("button", { name: "重试", exact: true })).toBeVisible();

    // 这个工程没有在役的沙盒：取消后队列在下一拍废弃它（零提交又干净，不用强制）。
    // 规格原文写「没有建沙盒」；可观测的是「取消后没有在役的沙盒」。
    await expect
      .poll(
        async () => (await readSandboxes(page, projectId)).every((item) => item.state === "merged"),
        { timeout: 60_000 },
      )
      .toBe(true);
    await page.goto(sessionsUrl());
    await expect(sandboxPanel(page).getByText("在役 0 · 配额 2")).toBeVisible({ timeout: 30_000 });
    clean();
  });

  test("入队被安检拦下（422）：命中的类型和次数常显在框下面，说明留在框里，什么都不落", async ({
    page,
  }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await page.goto(queueUrl());
    // 规则层的检查件只脱敏、不拦截（拦截留给以后的模型层）：真后端给不出 422，这里把入队接口的
    // 回执换成一记 422，走页面那条分支。清单的读取照常放过。
    await page.route(/\/api\/v1\/projects\/[^/]+\/queue\/tasks$/, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      await route.fulfill({
        status: 422,
        contentType: "application/json",
        body: JSON.stringify({
          error: {
            code: "queue_text_blocked",
            message: "安检拦下了这段任务说明：疑似向外传凭据",
            requestId: "e2e-422",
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
    await enqueue(page, "队列走查拦截：这段不该入队");
    await expect(page.getByText("任务说明被拦下了")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("github-token × 2、jwt × 1")).toBeVisible();
    await expect(page.getByLabel("任务说明")).toHaveValue("队列走查拦截：这段不该入队");
    expect(
      (await readTasks(page, projectId)).some((task) => task.text.includes("队列走查拦截")),
    ).toBe(false);
    clean();
  });

  test("任务清单拉取失败：如实说拉取失败，不显示成「还没有」（Q-57）", async ({ page }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await page.route(/\/api\/v1\/projects\/[^/]+\/queue\/tasks/, (route) => route.abort());
    await page.goto(queueUrl());
    await expect(page.getByText("任务清单拉取失败")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(/还没有在途的任务/)).toHaveCount(0);
    await expect(page.getByText(/最近没有收场的任务/)).toHaveCount(0);
    clean();
  });

  test("另一个看不见这个工程的账号：接口回 404，直敲地址是「不存在」（Q-05）", async ({ page }) => {
    const clean = watchForMistakes(page);
    await signIn(page, ACCOUNTS.other);
    const listed = await page.request.get(`/api/v1/projects/${projectId}/queue/tasks`);
    expect(listed.status()).toBe(404);
    await page.goto(queueUrl());
    await expect(page.getByText("这个工程不存在，或者你看不到它。")).toBeVisible({
      timeout: 15_000,
    });
    clean();
  });
});
