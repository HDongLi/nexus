// The queue page the way a colleague uses it (spec Q-56 to Q-60, the whole walkthrough): enqueue a
// task, it is queued at once and running within seconds, the sessions page shows the sandbox the
// queue opened, the fake assistant commits and reports done, the task completes and the project
// detail shows the merge commit. Enqueue another, the fake assistant reports blocked with an ask:
// the task waits for a person and the page lists the report and the ask; answer in the session,
// the task is running again; the assistant commits and reports done: complete. Enqueue a third and
// cancel it with two clicks (the first click can lapse). An outsider gets a 404. And not once a
// native dialog.
// 2026-11-30 (T-0043, review D-03 and D-04): the last test has a task wait again after it lost its
// sandbox; the row must not list the old blocked receipt. The page asks for one receipt by seq.
//
// Idempotence (2026-11-29, CI is Linux and retries once without resetting the backend): a serial
// group is retried as a whole, so every attempt creates its own project, named after the retry
// count. A project runs one task at a time, and the tasks an earlier attempt left behind would
// hold the retried ones in the queue; a fresh project starts from an empty queue.
import { expect, test } from "@playwright/test";
import { ACCOUNTS } from "./accounts.ts";
import {
  currentProjectId,
  enqueue,
  flow,
  latestSubject,
  openOwnQueue,
  projectUrl,
  queueUrl,
  sandboxName,
  sandboxOfTask,
  sandboxPanel,
  send,
  sessionList,
  sessionsUrl,
  shot,
  taskRow,
  taskWith,
  timed,
} from "./queue-kit.ts";
import {
  walkthroughQueueBlocked422,
  walkthroughQueueCancelTwoClicks,
  walkthroughQueueNoStaleRuling,
} from "./queue-steps.ts";
import { signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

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
    await page.waitForURL(new RegExp(`/sessions/${currentProjectId()}`));
    const entry = sandboxPanel(page).getByRole("link", { name: "任务队列" });
    await expect(entry).toBeVisible({ timeout: 15_000 });
    await shot(page, "06-sessions-entry");
    await entry.click();
    await expect(page).toHaveURL(new RegExp(`/projects/${currentProjectId()}/queue$`));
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
    // Q-60：10 秒内在跑。2026-12-12：全量并发 E2E 时若派发器 10 秒周期恰在入队 1 秒后到来，假助手提交收口会
    // 快于前端 5 秒轮询跳过瞬态「在跑」直达「完成」；仍核验派发态/沙盒（若仍在跑）、合入提交与沙盒归零。
    await expect(row.getByText(/^(在跑|完成)$/)).toBeVisible({ timeout: 20_000 });
    timed(testInfo, "入队 → 页面见「在跑/完成」（规格 Q-60：10 秒内在跑）", started);
    await shot(page, "02-queue-running");

    // 会话页的沙盒面板里多出一个队列建的沙盒（名字带固定的 task- 前缀，Q-19）；若已秒结则由合入提交名核验同一 task- 前缀。
    const taskA = await taskWith(page, "队列走查一");
    const nameA = sandboxName(taskA.id);
    if (taskA.status === "running") {
      await page.goto(sessionsUrl());
      await expect(sandboxPanel(page).locator("li").filter({ hasText: nameA })).toBeVisible({
        timeout: 30_000,
      });
      // 假助手提交一次、交一份 done：队列合入，任务完成（收尾在下一拍，10 秒一轮）。
      await page.goto(queueUrl());
    }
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
    await walkthroughQueueCancelTwoClicks(page);
    clean();
  });

  test("入队被安检拦下（422）：命中的类型和次数常显在框下面，说明留在框里，什么都不落", async ({
    page,
  }) => {
    const clean = watchForMistakes(page);
    await walkthroughQueueBlocked422(page);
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
    const listed = await page.request.get(`/api/v1/projects/${currentProjectId()}/queue/tasks`);
    expect(listed.status()).toBe(404);
    await page.goto(queueUrl());
    await expect(page.getByText("这个工程不存在，或者你看不到它。")).toBeVisible({
      timeout: 15_000,
    });
    clean();
  });

  test("受阻进等人：页面按序号只取那一份回执；回话回到在跑、沙盒被废弃再等人，行上不再列旧的裁决事项（审查 D-03、D-04）", async ({
    page,
  }, testInfo) => {
    test.setTimeout(180_000);
    const clean = watchForMistakes(page);
    await walkthroughQueueNoStaleRuling(page, testInfo);
    clean();
  });
});
