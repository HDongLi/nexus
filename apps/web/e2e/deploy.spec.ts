// The servers page's deploy half the way people use it (design 06b「端到端」's eight steps, the second half
// of spec RL-69; 2026-11-30 T-0053): an administrator registers a server and binds a project — the row reads
// "not deployed"; two clicks publish, the progress area walks the seven steps, the row turns green and the
// history gains a row; the queue advances the default branch, "ahead" appears, publish again; the fake server
// fails the health check, the release reads "failed, switched back to the previous version"; two clicks roll
// back; auto-release is switched on and the next merge publishes by itself; a disabled binding cannot be
// published and removing the server is refused with the reason shown; a non-administrator sees the page and the
// publish button but no administrator control, and an account that cannot see the project sees no row.
// Plus: every "cannot deploy" reason the preflight can reach from the page is shown in the confirm card, and
// the confirm button is held while the preflight is in flight.
// After the eight steps, in the same chain, the checks that need only one release (deploy-states.ts,
// deploy-timing.ts): the seven health dots, the other looks of the confirm card, the first release failing,
// the history filter and the detail dialog, the cleanup outcome arriving after "succeeded", and the
// preflight while a release is in flight.
//
// The remote side is the in-repo fake executor wrapped in the in-repo fake server (playwright.config.ts:
// SERVERS_EXECUTOR=fake). It lays real directories down, so the symlink checks judge what this machine can
// do, not the platform (deploy-kit.ts): a machine that cannot make a symlink skips publishing altogether, one
// that cannot rename over an existing link skips everything that needs a second switch. Linux CI runs all.
//
// Idempotence (CI is Linux and retries once without resetting the backend): every name carries this run's
// stamp and the retry count, and setup reuses whatever an earlier attempt left under the same name.
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import {
  arm,
  canReleaseAgain,
  canReleaseOnce,
  confirm,
  confirmCard,
  headOf,
  historyRows,
  preflightShown,
  progress,
  pushFiles,
  readBindings,
  readReleases,
  setFakeScript,
  SKIP_LINKS,
  SKIP_REPLACE,
} from "./deploy-kit.ts";
import {
  advanceThroughQueue,
  cannotDeployReasons,
  colleagueAndOutsider,
  confirmHeldWhilePreflight,
  deployedCode,
  narrowShot,
  openWithSession,
  row,
  scene,
  steps,
} from "./deploy-flow.ts";
import { confirmCardVariants, sevenHealthDots } from "./deploy-states.ts";
import { inFlightPreflight, lateCleanupOutcome } from "./deploy-timing.ts";
import { cardOf, readServers } from "./servers-kit.ts";
import { shot } from "./shots.ts";
import { watchForMistakes } from "./watch.ts";

/** 这一轮尝试的标记：工程名、服务器名、同事的账号都带着它（重试的那一轮用自己的）。 */
const stamp = Date.now().toString(36);

type Needs = "any" | "once" | "again";

/** 一条走查：声明它要哪种能力、给足时限、全程盯着脚本异常和原生弹窗。 */
function walk(
  title: string,
  needs: Needs,
  timeoutMs: number,
  body: (page: Page, testInfo: TestInfo) => Promise<void>,
): void {
  test(title, async ({ page }, testInfo) => {
    test.skip(needs === "once" && !canReleaseOnce, SKIP_LINKS);
    test.skip(needs === "again" && !canReleaseAgain, SKIP_REPLACE);
    test.setTimeout(timeoutMs);
    const clean = watchForMistakes(page);
    await body(page, testInfo);
    clean();
  });
}

/**
 * 等进度区把成功收场说出来：认结果那条提示条（role=status），不认整块的字。
 * 2026-11-30 整套实弹：日志里有一句「发布成功，用了 N 秒」（后端发成的事务里写的），记录还在跑、日志先到时
 * 整块的字就带着它了——认整块会提前放行。
 */
const succeeded = (page: Page): Promise<void> =>
  expect(progress(page).getByRole("status")).toContainText("发布成功", { timeout: 60_000 });
const historySays = (page: Page, word: string): Promise<void> =>
  expect(
    historyRows(page).filter({ hasText: scene.project.displayName }).filter({ hasText: word }),
  ).toBeVisible({ timeout: 15_000 });

test.describe.serial("服务器页的发布", () => {
  walk(
    "管理员建工程、推进部署声明、登记服务器、把工程加进这台：那一行「未发布」",
    "any",
    60_000,
    async (page, testInfo) => {
      await openWithSession(page, testInfo);
      await expect(row(page).getByText("未发布", { exact: true })).toBeVisible();
      await expect(row(page).getByText("还没发成过")).toBeVisible();
      await expect(row(page).getByRole("button", { name: "发布", exact: true })).toBeEnabled();
      // 还没有上一次发成的提交：不给「回退」（设计 06b「页面」）。
      await expect(row(page).getByRole("button", { name: "回退", exact: true })).toHaveCount(0);
      await shot(page, "d01-bound-not-deployed");
    },
  );

  walk(
    "预检不能发的几种原因逐条常显在确认卡里（规格 RL-35、RL-67）",
    "any",
    120_000,
    async (page, testInfo) => {
      await openWithSession(page, testInfo);
      await cannotDeployReasons(page, String(testInfo.retry), stamp);
    },
  );

  walk(
    "两步确认：预检在取的时候按钮按住不复原，结果到了才起算 3 秒；复原后卡还在，再点一下立刻进入确认态",
    "any",
    60_000,
    async (page, testInfo) => {
      await openWithSession(page, testInfo);
      await confirmHeldWhilePreflight(page);
    },
  );

  walk(
    "点两下发布：预检卡里是要发的提交；进度区走过七步；收场后绿点、发成的提交，历史多一条",
    "once",
    150_000,
    async (page, testInfo) => {
      await openWithSession(page, testInfo);
      const head = scene.head;
      await expect(row(page).getByText("未发布", { exact: true })).toBeVisible();
      // 健康检查让假服务器多等 6 秒：进度区「在走」的样子看得见。
      await setFakeScript([{ step: "health", okAfterMs: 6000 }]);
      await arm(row(page), "发布");
      await preflightShown(row(page), "发布");
      const card = confirmCard(row(page), "发布");
      await expect(card).toContainText(head.slice(0, 7));
      await expect(card).toContainText("这台上的提交");
      await expect(card).toContainText("这次没有可预告的迁移");
      await expect(card).toContainText("预检通过，可以发布");
      await shot(page, "d02-preflight-ok");
      await confirm(page, row(page), "发布");
      await expect(progress(page)).toContainText(
        `${scene.project.displayName} → ${scene.serverName}`,
      );
      await expect(progress(page)).toContainText("人发起");
      // 中间的样子：健康检查在走，它前面的通过或跳过，收尾还没轮到。
      await expect(steps(page).nth(5)).toContainText("在走", { timeout: 40_000 });
      await expect(steps(page).nth(0)).toContainText("通过");
      await expect(steps(page).nth(1)).toContainText("跳过");
      await expect(steps(page).nth(2)).toContainText("跳过");
      await expect(steps(page).nth(6)).toContainText("没轮到");
      await shot(page, "d02-progress-midway");
      await succeeded(page);
      await expect(steps(page).nth(6)).toContainText("通过");
      await expect(progress(page)).toContainText(`线上是提交 ${head.slice(0, 7)}`);
      await shot(page, "d02-progress-succeeded");
      await expect(row(page).getByText("健康", { exact: true })).toBeVisible({ timeout: 15_000 });
      await expect(deployedCode(page)).toHaveText(head.slice(0, 7));
      await expect(deployedCode(page)).toHaveAttribute("title", head);
      await expect(row(page).getByText("待发布", { exact: true })).toHaveCount(0);
      await historySays(page, "成功");
      await setFakeScript(null);
      // 430 像素：进度区、绑定行、历史都不横向滚动。
      await narrowShot(page, "d02-servers-narrow-430");
    },
  );

  walk(
    "只发过一次时点「回退」：确认卡说没有可回退的版本，也写着回退的两句后果（规格 RL-55、RL-56）",
    "once",
    60_000,
    async (page, testInfo) => {
      await openWithSession(page, testInfo);
      await arm(row(page), "回退");
      await preflightShown(row(page), "回退");
      const card = confirmCard(row(page), "回退");
      await expect(card).toContainText("会关掉这条绑定的自动发布");
      await expect(card).toContainText("已经执行的迁移不倒退");
      await expect(card.getByRole("alert")).toContainText("现在不能回退");
      await expect(card).toContainText("没有上一次发成的提交");
      await shot(page, "d09-preflight-nothing-to-rollback");
    },
  );

  walk(
    "队列推进默认分支：这一行亮「待发布」；再发一次，发成的提交跟着换",
    "again",
    240_000,
    async (page, testInfo) => {
      await openWithSession(page, testInfo);
      await advanceThroughQueue(page, "发布走查一");
      const next = await headOf(scene.project.id);
      expect(next).not.toBe(scene.head);
      // 合入成功那一刻平台重算待发布，页面 5 秒一轮（规格 RL-32、RL-68）。
      await expect(row(page).getByText("待发布", { exact: true })).toBeVisible({ timeout: 15_000 });
      await shot(page, "d03-ahead");
      await arm(row(page), "发布");
      await preflightShown(row(page), "发布");
      const card = confirmCard(row(page), "发布");
      await expect(card).toContainText(next.slice(0, 7));
      // 「这台上的提交」是上一次发成的那个。
      await expect(card).toContainText(scene.head.slice(0, 7));
      await confirm(page, row(page), "发布");
      await succeeded(page);
      await expect(deployedCode(page)).toHaveText(next.slice(0, 7));
      scene.head = next;
    },
  );

  walk(
    "健康检查不回：进度区说「发布失败，已切回上一版」，发成的提交还是上一次的（规格 RL-45）",
    "again",
    240_000,
    async (page, testInfo) => {
      await openWithSession(page, testInfo);
      await pushFiles(scene.project.id, { "README.md": "# 第三版\n" }, "第三版");
      // 健康检查挂到它 60 秒的时限（按超时失败）；挂住的时候把编排撤掉，自动回退那一段的健康检查读到的是全 ok。
      await setFakeScript([{ step: "health", outcome: "timeout" }]);
      await arm(row(page), "发布");
      await preflightShown(row(page), "发布");
      await confirm(page, row(page), "发布");
      await expect(steps(page).nth(5)).toContainText("在走", { timeout: 40_000 });
      await setFakeScript(null);
      await expect(progress(page)).toContainText("发布失败，已切回上一版", { timeout: 90_000 });
      // 进度区显示的是发布记录那一句；步骤那一句（after-switch.ts 给健康检查这一步的）在发布详情里。
      // 2026-11-30 持续集成 #53 实弹：这条在 Windows 上按能力跳过，原先凭设计稿写成在进度区找步骤那一句，
      // Linux 上一跑就红——本机跑不到的走查，断言的文字要从后端的句子里对出来。
      await expect(progress(page)).toContainText("健康检查没有成，已切回上一版");
      await shot(page, "d04-progress-failed-switched-back");
      await expect(deployedCode(page)).toHaveText(scene.head.slice(0, 7));
      await historySays(page, "失败");
      const failedRow = historyRows(page).filter({ hasText: scene.project.displayName });
      await failedRow.filter({ hasText: "失败" }).first().click();
      const detail = page.getByRole("dialog", { name: "发布详情" });
      await expect(detail).toBeVisible();
      await expect(detail.getByRole("list", { name: "七步详情" })).toContainText(
        "健康检查 60 秒内没有回 200",
      );
      await detail.getByRole("button", { name: "关闭" }).last().click();
    },
  );

  walk(
    "点两下回退：线上换回上一次的提交（规格 RL-55）",
    "again",
    150_000,
    async (page, testInfo) => {
      await openWithSession(page, testInfo);
      await arm(row(page), "回退");
      await preflightShown(row(page), "回退");
      const card = confirmCard(row(page), "回退");
      await expect(card).toContainText("会关掉这条绑定的自动发布");
      await expect(card).toContainText("已经执行的迁移不倒退");
      await expect(card).toContainText("可以回退");
      // 目标是上一次发成的那个提交（不是现在线上的这个）。
      const releases = await readReleases(page, `?projectId=${scene.project.id}&status=succeeded`);
      const previous = releases.find((item) => item.commit !== scene.head)?.commit;
      expect(previous).toBeDefined();
      await expect(card).toContainText((previous ?? "").slice(0, 7));
      await shot(page, "d05-rollback-preflight");
      await confirm(page, row(page), "回退");
      await expect(progress(page)).toContainText("回退", { timeout: 15_000 });
      await succeeded(page);
      await expect(deployedCode(page)).toHaveText((previous ?? "").slice(0, 7));
      scene.head = previous ?? scene.head;
    },
  );

  walk(
    "打开自动发布，再用队列推进默认分支：自己发起来，进度区自动盯上它，触发是自动（规格 RL-53）",
    "again",
    300_000,
    async (page, testInfo) => {
      await openWithSession(page, testInfo);
      await expect(progress(page)).toHaveCount(0);
      await row(page).getByRole("switch", { name: "自动发布" }).click();
      await expect(row(page).getByRole("switch", { name: "自动发布" })).toHaveAttribute(
        "aria-checked",
        "true",
      );
      // 没人点过发布：进度区要自己盯上它。假服务器发一条只要两三秒，而在途清单没有在途时 5 秒才问一次；
      // 让健康检查多等 12 秒，这条「在跑」的窗口才稳稳落进两次询问之间。
      await setFakeScript([{ step: "health", okAfterMs: 12_000 }]);
      await advanceThroughQueue(page, "发布走查二");
      // 得知默认分支前移之后 60 秒内发起（规格 RL-53），页面 2 秒内跟上（RL-68）；给规格的时限加一轮余量。
      await expect(progress(page)).toContainText("自动", { timeout: 90_000 });
      await shot(page, "d06-auto-release-running");
      await succeeded(page);
      await setFakeScript(null);
      const latest = await headOf(scene.project.id);
      await expect(deployedCode(page)).toHaveText(latest.slice(0, 7));
      const auto = (await readReleases(page, `?projectId=${scene.project.id}`)).find(
        (item) => item.commit === latest,
      );
      expect(auto?.trigger).toBe("auto");
      scene.head = latest;
    },
  );

  walk(
    "管理员停用这条绑定：「已停用」、发布按钮点不动、原因常显；移除这台服务器被拒，原因常显（规格 RL-24、RL-19）",
    "any",
    60_000,
    async (page, testInfo) => {
      await openWithSession(page, testInfo);
      await row(page).getByRole("button", { name: "停用", exact: true }).click();
      await expect(row(page).getByText("已停用", { exact: true })).toBeVisible({ timeout: 15_000 });
      await expect(row(page).getByRole("button", { name: "发布", exact: true })).toBeDisabled();
      await expect(row(page).getByText("这条绑定已停用，恢复后才能发布")).toBeVisible();
      await shot(page, "d07-binding-disabled");
      // 绑定的「移除绑定」也是两下：第一下进入确认态，没有第二下 3 秒后自己复原，绑定还在。
      const drop = row(page).getByRole("button", { name: "移除绑定", exact: true });
      await drop.click();
      await expect(row(page).getByRole("button", { name: "再点一次确认移除" })).toBeVisible();
      await shot(page, "d07-remove-binding-armed");
      await expect(drop).toBeVisible({ timeout: 10_000 });
      const own = (await readServers(page)).find((server) => server.name === scene.serverName)?.id;
      expect(own).toBeDefined();
      expect(
        (await readBindings(page, own ?? "")).some((item) => item.projectId === scene.project.id),
      ).toBe(true);
      const card = cardOf(page, scene.serverName);
      await card.getByRole("button", { name: "移除", exact: true }).click();
      const armed = card.getByRole("button", { name: "再点一次确认" });
      await expect(armed).toBeVisible();
      // 第一下：后果在卡内常显，不只在悬停标题里（审查 D-07）。
      await expect(card).toContainText("先把工程移出这台");
      await shot(page, "d07-remove-armed-hint");
      await armed.click();
      await expect(card.getByRole("alert")).toContainText("这台服务器上还有工程绑着", {
        timeout: 15_000,
      });
      expect((await readServers(page)).some((server) => server.name === scene.serverName)).toBe(
        true,
      );
      await shot(page, "d07-remove-refused");
    },
  );

  test("非管理员看得到这页和自己看得见的服务器，发布按钮在、没有管理的按钮；看不见这个工程的账号，卡里没有这一行（规格 RL-34、RL-05）", async ({
    page,
    browser,
  }, testInfo) => {
    // 三次登录、三个浏览器上下文：单跑 20 秒，整套并行时 28 秒。2026-11-30 整套实弹：默认的 30 秒被挤爆过一次，
    // 后面同一条链的四条跟着没跑。给到 90 秒。
    test.setTimeout(90_000);
    const clean = watchForMistakes(page);
    await colleagueAndOutsider(browser, page, testInfo);
    clean();
  });

  // ---- 八步之后：只要发得成一次就看得到的那几种状态（deploy-states.ts、deploy-timing.ts）。放在同一条链里：假服务器的编排文件一轮只有一份。 ----
  walk(
    "七种健康圆点各一个样子，同屏分得出来；运行的版本和发出去的不一致时行里一句（规格 RL-29 到 RL-31）",
    "once",
    300_000,
    async (page, testInfo) => {
      await openWithSession(page, testInfo);
      await sevenHealthDots(page, testInfo);
    },
  );

  walk(
    "预检卡的另几种：迁移预告、停用后 30 秒内自己更新；第一次发布就失败「没有切回」；历史过滤与详情（规格 RL-35、RL-45、RL-58）",
    "once",
    300_000,
    async (page, testInfo) => {
      await openWithSession(page, testInfo);
      await confirmCardVariants(page, testInfo);
    },
  );

  walk(
    "收尾的结局比「成功」晚到：进度区接着取，直到收尾有了结局才停，不给「发布成功」旁边永远挂着「收尾 没轮到」（规格 RL-46、RL-68）",
    "once",
    120_000,
    async (page, testInfo) => {
      await openWithSession(page, testInfo);
      await lateCleanupOutcome(page, testInfo);
    },
  );

  walk(
    "有发布在跑：进度区自己盯上最早的那一条，另一条上点「发布」，预检卡说「有发布还在跑」（规格 RL-35）",
    "once",
    120_000,
    async (page, testInfo) => {
      await openWithSession(page, testInfo);
      await inFlightPreflight(page, testInfo);
    },
  );
});
