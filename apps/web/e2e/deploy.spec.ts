// Then the confirm card's "cannot deploy" reasons and the button held while the preflight is in flight; after the
// eight steps, in the same chain, the checks that need one release (deploy-states.ts, deploy-timing.ts), and what
// the second review asked for around a release that settles (deploy-endings.ts, deploy-settling.ts, 2026-12-01).
//
// The remote side is the in-repo fake server (playwright.config.ts: SERVERS_EXECUTOR=fake); it lays real
// directories down, so what this machine can do decides which steps run (deploy-kit.ts) — Linux CI runs all.
// CI retries once without resetting the backend: every name carries this run's stamp and the retry count.
import { expect, test } from "@playwright/test";
import {
  arm,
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
} from "./deploy-kit.ts";
import {
  advanceThroughQueue,
  cannotDeployReasons,
  colleagueAndOutsider,
  confirmHeldWhilePreflight,
  deployedCode,
  historySays,
  narrowShot,
  openWithSession,
  rollbackTarget,
  rolledBackTo,
  row,
  scene,
  steps,
  succeeded,
  walk,
} from "./deploy-flow.ts";
import { endingWalks } from "./deploy-endings.ts";
import { settlingWalks } from "./deploy-settling.ts";
import { confirmCardVariants, sevenHealthDots } from "./deploy-states.ts";
import { autoFollowedStays, inFlightPreflight, lateCleanupOutcome } from "./deploy-timing.ts";
import { cardOf, readServers } from "./servers-kit.ts";
import { shot } from "./shots.ts";
import { watchForMistakes } from "./watch.ts";

/** 这一轮尝试的标记：工程名、服务器名、同事的账号都带着它（重试的那一轮用自己的）。 */
const stamp = Date.now().toString(36);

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
    "两步确认：预检在取的时候按钮按住不复原，结果到了才起算 8 秒；复原后卡还在，再点一下立刻进入确认态",
    "any",
    // 2026-12-01：复原的窗口 3 秒成 8 秒，预检演的 4.5 秒成 9 秒，这一条里要真等的两段各长了几秒。
    90_000,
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
      // 条目带 host 只编排自己这台：整套端到端并行时，别份 spec（如数据工单）的发布别被这张表拖住
      // （review-09b 观察 (c)，2026-12-04；不带 host 的条目对所有主机生效）。
      await setFakeScript([{ host: scene.host, step: "health", okAfterMs: 6000 }]);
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
      // 条目带 host 只挂自己这台：不带 host 的条目对所有主机生效，整套并行时别份 spec 的发布会被
      // 这条「健康检查超时」误伤（review-09b 观察 (c)，2026-12-04——数据工单那份的现场靠一次发成）。
      await setFakeScript([{ host: scene.host, step: "health", outcome: "timeout" }]);
      await arm(row(page), "发布");
      await preflightShown(row(page), "发布");
      await confirm(page, row(page), "发布");
      await expect(steps(page).nth(5)).toContainText("在走", { timeout: 40_000 });
      await setFakeScript(null);
      await expect(progress(page)).toContainText("发布失败，已切回上一版", { timeout: 90_000 });
      await shot(page, "d04-progress-failed-switched-back");
      await expect(deployedCode(page)).toHaveText(scene.head.slice(0, 7));
      await historySays(page, "失败");
      const failedRow = historyRows(page).filter({ hasText: scene.project.displayName });
      await failedRow.filter({ hasText: "失败" }).first().click();
      const detail = page.getByRole("dialog", { name: "发布详情" });
      await expect(detail).toBeVisible();
      // 进度区收场后说的是结果那一句；发布记录的原因在详情里（带着切回去的那个提交），七步里各有自己那一句。
      // 2026-11-30 持续集成 #53 实弹：本机跑不到的走查，断言的文字要从后端的句子里对出来，别凭设计稿写。
      await expect(detail).toContainText(
        `健康检查没有成，已切回上一版（${scene.head.slice(0, 7)}），线上是上一版`,
      );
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
      // 目标是上一次发成的那个提交（不是现在线上的这个）：按接口读，见 rollbackTarget（持续集成 #54 实弹）。
      const previous = await rollbackTarget(page);
      expect(previous).not.toBe("");
      await expect(card).toContainText(previous.slice(0, 7));
      await shot(page, "d05-rollback-preflight");
      await confirm(page, row(page), "回退");
      await expect(progress(page)).toContainText("回退", { timeout: 15_000 });
      await succeeded(page);
      await rolledBackTo(page, previous);
      scene.head = previous;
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
      // 同上：带 host 只拖自己这台（review-09b 观察 (c)，2026-12-04）。
      await setFakeScript([{ host: scene.host, step: "health", okAfterMs: 12_000 }]);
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
    // 2026-12-01：等「移除绑定」复原的那一段从 3 秒成了 8 秒。
    90_000,
    async (page, testInfo) => {
      await openWithSession(page, testInfo);
      await row(page).getByRole("button", { name: "停用", exact: true }).click();
      await expect(row(page).getByText("已停用", { exact: true })).toBeVisible({ timeout: 15_000 });
      await expect(row(page).getByRole("button", { name: "发布", exact: true })).toBeDisabled();
      await expect(row(page).getByText("这条绑定已停用，恢复后才能发布")).toBeVisible();
      await shot(page, "d07-binding-disabled");
      // 绑定的「移除绑定」也是两下：第一下进入确认态，没有第二下 8 秒后自己复原（2026-12-01 起，原 3 秒），绑定还在。
      const drop = row(page).getByRole("button", { name: "移除绑定", exact: true });
      await drop.click();
      await expect(row(page).getByRole("button", { name: "再点一次确认移除" })).toBeVisible();
      await shot(page, "d07-remove-binding-armed");
      await expect(drop).toBeVisible({ timeout: 15_000 });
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
    "没人点过发布、进度区自己盯上的那一条收场后：结果留着直到人点关闭，历史里多出它（规格 RL-66、RL-58）",
    "once",
    120_000,
    async (page, testInfo) => {
      await openWithSession(page, testInfo);
      await autoFollowedStays(page, testInfo);
    },
  );

  // 收场的几种样子（审查 D-04、D-08、D-09、观察 (b)、退修件 (c)），2026-12-01 T-0063：页面怎么说在 deploy-endings.ts，
  // 收场那一刻做什么在 deploy-settling.ts。都放在「有发布在跑」那一条之前，理由同上一条：那一条留下两条挂在半路的
  // 发布，之后在途清单不再空，「从有到无」那一条就演不出来。
  endingWalks(walk);
  settlingWalks(walk);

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
