// The deploy spec's timing checks (2026-11-30, T-0053): orders of arrival the page has to live with.
//   - The cleanup step's outcome arrives after "succeeded" (spec RL-46: the platform records the success
//     first, then runs the last step and records how it went). The progress area has to keep reading until
//     that outcome is in, or "succeeded" sits next to "cleanup not reached" for good (seen once in a
//     whole-suite run under load; eleven single-spec runs never showed it).
//   - A release the progress area picked up by itself is gone from the in-flight list the moment it
//     settles; its result has to stay anyway (spec RL-66; design 06b「页面」). 2026-11-30, CI #55: the
//     area was unmounted at that moment and "succeeded" was never shown once.
//   - While a release is in flight the progress area follows the oldest running one by itself, and the
//     preflight on another binding says so (spec RL-35; design 06b「页面」).
// All run inside deploy.spec.ts's serial chain, for the same reason as deploy-states.ts. Data goes in
// through the API the page itself reads; the looking happens on the page. Nothing here decides anything.
import { expect, type Page, type TestInfo } from "@playwright/test";
import {
  arm,
  confirm,
  confirmCard,
  declaration,
  ensureBinding,
  ensureProject,
  ensureServer,
  headOf,
  historyRows,
  preflightShown,
  progress,
  pushFiles,
  readReleases,
  rowOf,
  setFakeScript,
  startRelease,
  waitSettled,
  type DeployProject,
  type ReleaseRow,
} from "./deploy-kit.ts";
import { steps } from "./deploy-flow.ts";
import { openServers } from "./servers-kit.ts";
import { shot, shotOf } from "./shots.ts";

const stamp = Date.now().toString(36);

/** 头几回读到「成功」时，收尾被改回「没轮到」的次数（每次 2 秒，共约 6 秒的尾巴）。 */
const CLEANUP_TAIL_ROUNDS = 3;
const RELEASE_DETAIL = /\/api\/v1\/releases\/[^/?]+$/;

/**
 * 收尾的结局比「成功」晚到（规格 RL-46：后端先记发成，再走收尾那一步并补记它的结局；收尾删旧目录失败不算发布失败）。
 * 负载一上来，页面先读到的「成功」后面收尾还是「没轮到」。2026-11-30 整套并行实弹：进度区的轮询一见成功就停，
 * 「发布成功」旁边永远挂着「收尾 没轮到」。这里把这一次演确定：这个工程头三回「成功」的回包，收尾都改回「没轮到」
 * 再交给页面（其余都是真的）。进度区要接着取，直到收尾有了结局才停。
 */
export async function lateCleanupOutcome(page: Page, testInfo: TestInfo): Promise<void> {
  const attempt = String(testInfo.retry);
  const project = await ensureProject(
    page,
    `e2e-tail-${stamp}-${attempt}`,
    `收尾晚到的工程 ${attempt}`,
  );
  await pushFiles(project.id, {
    "nexus.deploy.json": declaration(),
    "README.md": "# 收尾\n",
  });
  const name = `收尾晚到 ${stamp}-${attempt}`;
  await ensureBinding(page, project.id, await ensureServer(page, name, `10.3.${attempt}.21`));
  let held = 0;
  // 盯着的这一条记录被页面取了几回。页面上别的绑定的「上一次发布」也读这个接口，按发布编号只数这一条。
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
    if (held >= CLEANUP_TAIL_ROUNDS || body.release.status !== "succeeded") {
      await route.fulfill({ response });
      return;
    }
    if (body.release.projectId !== project.id) {
      await route.fulfill({ response });
      return;
    }
    held += 1;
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
  const row = rowOf(page, name, project.displayName);
  await arm(row, "发布");
  await preflightShown(row, "发布");
  await confirm(page, row, "发布");
  const mine = (await readReleases(page, `?projectId=${project.id}`)).sort((a, b) =>
    b.startedAt.localeCompare(a.startedAt),
  )[0];
  expect(mine).toBeDefined();
  if (mine !== undefined) releaseId = mine.id;
  // 成功已经记上：认结果那条提示条（role=status），不认整块的字——日志里有一句「发布成功，用了 N 秒」，
  // 是后端在发成的事务里写的（modules/deploy/succeed.ts），记录还在跑、日志先到时整块就带着这几个字了。
  // 2026-11-30 整套实弹：认整块的字提前放行，截下来的是「在跑」。
  const result = progress(page).getByRole("status");
  await expect(result).toContainText("发布成功", { timeout: 60_000 });
  // 尾巴看得见：成功已经记上，收尾还没结局。
  await expect(steps(page).nth(6)).toContainText("没轮到");
  await shotOf(progress(page), "d16-succeeded-cleanup-still-pending");
  // 接着取：演的三回过去了，真的回包到，收尾有了结局；结果那条还在。
  await expect(steps(page).nth(6)).toContainText("通过", { timeout: 20_000 });
  await expect(result).toContainText("发布成功");
  await shotOf(progress(page), "d16-cleanup-outcome-arrived");
  // 有了结局就停：之后不再读这一条记录（等比两轮多一点的时间看，断言的是「过了这么久还没有」）。
  const settled = asked.length;
  await page.waitForTimeout(5000);
  expect(asked.length).toBe(settled);
  await page.unroute(RELEASE_DETAIL);
}

/** 这一条发布的「工程 → 服务器」：工程名问工程清单，服务器名记录自己带着。 */
async function headingOf(page: Page, release: ReleaseRow): Promise<string> {
  const listed = await page.request.get("/api/v1/projects");
  const projects = ((await listed.json()) as { projects: DeployProject[] }).projects;
  const name = projects.find((item) => item.id === release.projectId)?.displayName;
  expect(name).toBeDefined();
  return `${name} → ${release.serverName}`;
}

/**
 * 没人点过发布、进度区自己盯上的那一条收场之后（规格 RL-66；设计 06b「页面」：收场后显示结果，一直留到人点关闭
 * 或另一条被盯上）：结果留着，不随它离开在途清单而消失；收场那一刻历史清单作废重取，这条记录出现在历史里；
 * 人点关闭才走。发布从接口发起（页面上没人点过它）：进度区是靠在途清单自己盯上的。只要「能发一次」。
 * 2026-11-30 持续集成 #55 实弹：followed 只从在途清单推，这条一收场进度区当场卸掉，「发布成功」一次也没显示过，
 * 收场那一刻该作废的历史清单也没作废。八步里「自动发布」那一步只在 Linux 上跑得到，这一条哪儿都跑得到。
 * 放在「有发布在跑」那一条之前：那一条留下两条挂在半路的发布，之后在途清单不再空。
 */
export async function autoFollowedStays(page: Page, testInfo: TestInfo): Promise<void> {
  const attempt = String(testInfo.retry);
  const project = await ensureProject(
    page,
    `e2e-auto-${stamp}-${attempt}`,
    `自动盯上的工程 ${attempt}`,
  );
  await pushFiles(project.id, {
    "nexus.deploy.json": declaration(),
    "README.md": "# 自动盯上\n",
  });
  const name = `自动盯上 ${stamp}-${attempt}`;
  const host = `10.3.${attempt}.31`;
  const binding = await ensureBinding(page, project.id, await ensureServer(page, name, host));
  await waitSettled(page);
  // 健康检查让假服务器多等 12 秒：进度区要显示得出「在走」的样子，窗口得比页面跟上来用的时间长得多。
  // 2026-12-07 CI #128 并发隔离补齐：带 host 只编排自己这台，不拖慢并发中的其他 spec 发布。
  await setFakeScript([{ host, step: "health", okAfterMs: 12_000 }]);
  await startRelease(page, binding.id);
  await openServers(page);
  await expect(progress(page)).toContainText(project.displayName, { timeout: 20_000 });
  await expect(steps(page).nth(5)).toContainText("在走");
  await shotOf(progress(page), "d17-autofollowed-running");
  // 成功已经记上：认结果那条提示条（role=status），理由同 lateCleanupOutcome。
  const result = progress(page).getByRole("status");
  await expect(result).toContainText("发布成功", { timeout: 60_000 });
  // 结果留着：过了两轮在途清单（空的时候 5 秒一轮）还在。
  await page.waitForTimeout(7000);
  await expect(result).toContainText("发布成功");
  await shotOf(progress(page), "d17-autofollowed-result-stays");
  // 收场那一刻历史清单作废重取：这条记录在历史里（历史自己不轮询，规格 RL-58）。
  await expect(
    historyRows(page).filter({ hasText: project.displayName }).filter({ hasText: "成功" }),
  ).toBeVisible({ timeout: 15_000 });
  // 人点关闭才走；行上是发成的提交。
  await progress(page).getByRole("button", { name: "关闭进度" }).click();
  await expect(progress(page)).toHaveCount(0);
  await expect(rowOf(page, name, project.displayName).locator("code").first()).toHaveText(
    (await headOf(project.id)).slice(0, 7),
  );
  await setFakeScript(null);
}

/**
 * 有发布在跑（规格 RL-35；设计 06b「页面」）：两条发布停在取码的上传那一步，一直「在跑」；
 * 没人点过发布，进度区自己盯上在途里最早发起的那一条；另一条上点「发布」，预检卡说「有发布还在跑」。
 */
export async function inFlightPreflight(page: Page, testInfo: TestInfo): Promise<void> {
  const attempt = String(testInfo.retry);
  const stuck: { name: string; host: string; bindingId: string; project: DeployProject }[] = [];
  for (const n of [1, 2]) {
    const project = await ensureProject(
      page,
      `e2e-stuck-${n}-${stamp}-${attempt}`,
      `挂在半路的工程 ${n}（${attempt}）`,
    );
    await pushFiles(project.id, {
      "nexus.deploy.json": declaration(),
      "README.md": "# 挂\n",
    });
    const name = `挂在半路 ${n} ${stamp}-${attempt}`;
    const host = `10.3.${attempt}.${n + 11}`;
    const serverId = await ensureServer(page, name, host);
    const binding = await ensureBinding(page, project.id, serverId);
    stuck.push({ name, host, bindingId: binding.id, project });
  }
  await setFakeScript(stuck.map((row) => ({ host: row.host, step: "upload", outcome: "hang" })));
  for (const row of stuck) await startRelease(page, row.bindingId);
  await openServers(page);
  // 在途里最早发起的那一条（接口说的；上一次尝试留下的挂在半路的发布也算在途）。
  const oldest = (await readReleases(page, "?status=running")).sort((a, b) =>
    a.startedAt.localeCompare(b.startedAt),
  )[0];
  expect(oldest).toBeDefined();
  if (oldest === undefined) return;
  await expect(progress(page)).toContainText(await headingOf(page, oldest), { timeout: 20_000 });
  await expect(progress(page)).toContainText("正在取码");
  await shot(page, "d15-progress-autofollows-oldest");
  const second = stuck[1];
  if (second === undefined) throw new Error("没有第二台");
  await expect(progress(page)).not.toContainText(second.project.displayName);
  const row = rowOf(page, second.name, second.project.displayName);
  await arm(row, "发布");
  await preflightShown(row, "发布");
  const card = confirmCard(row, "发布");
  await expect(card.getByRole("alert")).toContainText("现在不能发布");
  await expect(card).toContainText("有发布还在跑");
  await shot(page, "d15-preflight-in-flight");
  // 挂着的那两条到这一轮的后端收掉为止才停：编排撤了也不放行（只在每条命令之前读）。
  await setFakeScript(null);
}
