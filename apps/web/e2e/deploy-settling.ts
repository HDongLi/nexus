// The deploy spec's checks on what the page does when a release settles without its progress area seeing it
// (2026-12-01, T-0063; second review of the sixth slice, review-06b-deploy.md). What the page says about a
// release that ended badly is deploy-endings.ts. Both run inside deploy.spec.ts's serial chain, for the same
// reason as deploy-states.ts: the fake server's script file is one per run. Data goes in through the API the
// page itself reads; the looking happens on the page. Nothing here decides anything.
//   - D-08: a release started through the API while the page is open, progress area dismissed — history
//     refetches by itself when the in-flight list empties (spec RL-58, RL-68).
//   - 退修件 (c): the cleanup outcome never arrives — at the 90-second cap polling stops and the page says
//     why, and what to do (spec RL-46, RL-68).
import { expect, type Page, type TestInfo } from "@playwright/test";
import {
  arm,
  confirm,
  history,
  historyRows,
  preflightShown,
  progress,
  rowOf,
  setFakeScript,
  startRelease,
  waitSettled,
} from "./deploy-kit.ts";
import { latestOf, sceneOf } from "./deploy-endings.ts";
import { steps, walk, type Needs } from "./deploy-flow.ts";
import { openServers } from "./servers-kit.ts";
import { signIn } from "./sign-in.ts";
import { shotOf } from "./shots.ts";

/** 收尾的结局最多跟这么久（lib/deploy-poll.ts 的 CLEANUP_TAIL_MS，单元测试钉着这个数）。 */
const CLEANUP_TAIL_MS = 90_000;
const RELEASE_DETAIL = /\/api\/v1\/releases\/[^/?]+$/;
const stamp = Date.now().toString(36);

/**
 * 进度区没经手的收场（审查 D-08；规格 RL-58、RL-68）：页面打开之后从接口发起一条发布，人把自动盯上的进度区关掉。
 * 它收场时在途清单从「有」变成「没有」，历史那一份查询跟着作废——这条记录出现在历史里，说的是成功。
 * 没有这一下的话历史自己不轮询，要等人点刷新。只要「能发一次」。
 */
export async function historyFollowsSettlement(page: Page, testInfo: TestInfo): Promise<void> {
  const attempt = String(testInfo.retry);
  const scene = await sceneOf(
    page,
    testInfo,
    "e2e-follow",
    "别处收场的工程",
    `别处收场 ${stamp}-${attempt}`,
    `10.3.${attempt}.43`,
  );
  await openServers(page);
  // 历史的第一页已经取过（它自己不轮询）：这时还没有这个工程的记录。
  await expect(history(page)).not.toContainText("正在取发布记录");
  await expect(historyRows(page).filter({ hasText: scene.project.displayName })).toHaveCount(0);
  // 健康检查多等 12 秒：页面要来得及在在途清单里看到它（没有在途时 5 秒才问一次）。
  // 2026-12-07 CI #128 并发隔离补齐：带 host 只编排自己这台，不拖慢并发中的其他 spec 发布。
  await setFakeScript([{ host: scene.host, step: "health", okAfterMs: 12_000 }]);
  await startRelease(page, scene.bindingId);
  await expect(progress(page)).toContainText(scene.project.displayName, { timeout: 20_000 });
  await progress(page).getByRole("button", { name: "关闭进度" }).click();
  await expect(progress(page)).toHaveCount(0);
  await waitSettled(page);
  await setFakeScript(null);
  await expect(
    historyRows(page).filter({ hasText: scene.project.displayName }).filter({ hasText: "成功" }),
  ).toBeVisible({ timeout: 15_000 });
  await shotOf(history(page), "d20-history-follows-settlement");
}

/**
 * 成功之后收尾一直等不到结局，跟满 90 秒的上限（退修件 (c)；规格 RL-46、RL-68）。只有平台死在「记成功」和「收尾」之间
 * 才会真到：这里把这个工程的每一条「成功」回包的收尾都改回「没轮到」。页面接着取；把浏览器的钟拨过上限之后：
 * 不再读这一条记录，进度区多一行解释和怎么办，结果条照旧是「发布成功」。点页头的刷新重取一次，那一句收掉。
 * 只要「能发一次」。
 *
 * 钟怎么拨（2026-12-01 实弹）：页面加载之前 clock.install()，页面的钟和定时器从此都是假的、照真实时间自己走；
 * 到时候 clock.fastForward() 跳过 91 秒，到点的定时器各触发一次。不用真等 90 秒，产品代码里也不留测试的口子。
 * 先试过 clock.setFixedTime()（只定住 Date.now）：它会把全局的 setInterval 换成假的，之前排上的定时器从此清不掉——
 * 上限到了页面明明已经不再排轮询（每次判定都是「停」），那条旧的定时器却还在读。
 */
export async function cleanupTailCapped(page: Page, testInfo: TestInfo): Promise<void> {
  const attempt = String(testInfo.retry);
  await page.clock.install({ time: Date.now() });
  const scene = await sceneOf(
    page,
    testInfo,
    "e2e-cap",
    "收尾等不到结局的工程",
    `收尾等不到结局 ${stamp}-${attempt}`,
    `10.3.${attempt}.44`,
  );
  let releaseId = "";
  const asked: number[] = [];
  page.on("request", (request) => {
    if (releaseId !== "" && request.url().endsWith(`/releases/${releaseId}`))
      asked.push(Date.now());
  });
  await page.route(RELEASE_DETAIL, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      release: { projectId: string; status: string; steps: Record<string, unknown>[] };
    };
    if (body.release.projectId !== scene.project.id || body.release.status !== "succeeded") {
      await route.fulfill({ response });
      return;
    }
    await route.fulfill({
      response,
      json: {
        release: {
          ...body.release,
          steps: body.release.steps.map((step, index) =>
            index === 6 ? { ...step, status: "pending", reason: "" } : step,
          ),
        },
      },
    });
  });
  await openServers(page);
  const row = rowOf(page, scene.name, scene.project.displayName);
  await arm(row, "发布");
  await preflightShown(row, "发布");
  await confirm(page, row, "发布");
  releaseId = (await latestOf(page, scene.project.id)).id;
  // 成功已经记上：认结果那条提示条（role=status），理由同 deploy-timing.ts 的 lateCleanupOutcome。
  const result = progress(page).getByRole("status");
  await expect(result).toContainText("发布成功", { timeout: 60_000 });
  await expect(steps(page).nth(6)).toContainText("没轮到");
  // 上限没到：没有那句解释，还在接着取。
  await expect(progress(page)).not.toContainText("不再自动更新");
  const before = asked.length;
  await page.waitForTimeout(5000);
  expect(asked.length, "上限之内还在读这一条记录").toBeGreaterThan(before);
  // 拨过上限：到点的那一次轮询读回还是「收尾 没轮到」，判定翻成「停、是上限」。
  await page.clock.fastForward(CLEANUP_TAIL_MS + 1000);
  await expect(progress(page)).toContainText("收尾的结局还没有到", { timeout: 15_000 });
  await expect(progress(page)).toContainText("90 秒");
  await expect(progress(page)).toContainText("点右上角的刷新再看");
  // 解释是普通文字，不是另一条提示条；结果条和七步照旧。
  await expect(progress(page).getByRole("status")).toHaveCount(1);
  await expect(progress(page).getByRole("alert")).toHaveCount(0);
  await expect(result).toContainText("发布成功");
  await expect(steps(page).nth(6)).toContainText("没轮到");
  await shotOf(progress(page), "d21-cleanup-tail-capped");
  // 到了上限就停：之后不再读这一条记录。
  const settled = asked.length;
  await page.waitForTimeout(5000);
  expect(asked.length, "上限到了还在读").toBe(settled);
  // 怎么办：点页头的刷新。真的回包里收尾早有了结局——那一句解释收掉，收尾是「通过」。
  await page.unroute(RELEASE_DETAIL);
  await page.getByRole("button", { name: "刷新" }).click();
  await expect(steps(page).nth(6)).toContainText("通过", { timeout: 15_000 });
  await expect(progress(page)).not.toContainText("收尾的结局还没有到");
  await expect(result).toContainText("发布成功");
}

type WalkBody = (page: Page, testInfo: TestInfo) => Promise<void>;

/** 这两条走查登记进 deploy.spec.ts 的串行组（排在「有发布在跑」那一条之前，见那边的注释）。 */
export function settlingWalks(walks: typeof walk): void {
  const WALKS: readonly [string, Needs, number, WalkBody][] = [
    [
      "进度区没经手的收场（别处发起、进度区关掉了）：在途清单从有到无，历史自己跟上（审查 D-08；规格 RL-58、RL-68）",
      "once",
      150_000,
      historyFollowsSettlement,
    ],
    [
      "成功之后收尾一直等不到结局，跟满 90 秒上限：不再自动取，进度区给一句解释和怎么办，点刷新就更新（退修件 (c)；规格 RL-46、RL-68）",
      "once",
      150_000,
      cleanupTailCapped,
    ],
  ];
  // 管理员先登录（同八步里每一条开头的 openWithSession）；现场各条自己造，不用八步那一套。
  for (const [title, needs, timeoutMs, body] of WALKS)
    walks(title, needs, timeoutMs, async (page, testInfo) => {
      await signIn(page);
      await body(page, testInfo);
    });
}
