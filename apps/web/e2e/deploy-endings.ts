// The deploy spec's checks on what the page says about a release that ended badly (2026-12-01, T-0063; second
// review of the sixth slice, review-06b-deploy.md). What the page does when one settles is deploy-settling.ts.
// All run inside deploy.spec.ts's serial chain, for the same reason as deploy-states.ts: the fake server's
// script file is one per run. Data goes in through the API the page itself reads; the looking happens on the
// page. Nothing here decides anything.
//   - D-09: a release that fails before the switch says「线上没动」— result bar, binding row, detail dialog.
//   - D-04: an interrupted record whose step still reads running shows「没跑完」and nothing pulses.
//   - T-0064: the sentence comes from the kind the platform recorded (failureKind); the fourth kind, unconfirmed,
//     says「线上是哪一版没有确认」in all three places (the in-repo fake server cannot produce it, so the record
//     is rewritten at the network edge).
//   - 观察 (b): the confirm card already says why not — a 409 adds no second red notice; a 500 still does.
// A record is altered only at the network edge (page.route), never in the backend: the case the in-repo fake
// server cannot produce (the platform dying mid-release) is shaped there, the rest is real.
import { expect, type Locator, type Page, type TestInfo } from "@playwright/test";
import {
  arm,
  confirm,
  confirmCard,
  declaration,
  ensureBinding,
  ensureProject,
  ensureServer,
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
import { steps, walk, type Needs } from "./deploy-flow.ts";
import { openServers } from "./servers-kit.ts";
import { signIn } from "./sign-in.ts";
import { shot, shotOf } from "./shots.ts";

const stamp = Date.now().toString(36);
const RELEASE_DETAIL = /\/api\/v1\/releases\/[^/?]+$/;
const RUNNING_LIST = /\/api\/v1\/releases\?status=running$/;
const START_RELEASE = /\/api\/v1\/bindings\/[^/]+\/releases$/;

export interface Scene {
  project: DeployProject;
  /** 服务器的名字。 */
  name: string;
  host: string;
  bindingId: string;
}

/** 造一条走查自己的现场：带声明的工程、一台、绑定；等到没有在途的发布。幂等（重试不重置后端数据）。 */
export async function sceneOf(
  page: Page,
  testInfo: TestInfo,
  slug: string,
  displayName: string,
  serverName: string,
  host: string,
  files: Record<string, string> = { "nexus.deploy.json": declaration() },
): Promise<Scene> {
  const attempt = String(testInfo.retry);
  const project = await ensureProject(
    page,
    `${slug}-${stamp}-${attempt}`,
    `${displayName} ${attempt}`,
  );
  await pushFiles(project.id, { ...files, "README.md": `# ${displayName}\n` });
  const binding = await ensureBinding(page, project.id, await ensureServer(page, serverName, host));
  await waitSettled(page);
  return { project, name: serverName, host, bindingId: binding.id };
}

/** 这个工程最新的那条发布记录（接口说的）。 */
export async function latestOf(page: Page, projectId: string): Promise<ReleaseRow> {
  const mine = (await readReleases(page, `?projectId=${projectId}`)).sort((a, b) =>
    b.startedAt.localeCompare(a.startedAt),
  )[0];
  expect(mine, "这个工程还没有发布记录").toBeDefined();
  if (mine === undefined) throw new Error("这个工程还没有发布记录");
  return mine;
}

/** 历史里这个工程的第一行点开，回详情对话框（等七步画出来）。 */
async function openDetail(page: Page, project: DeployProject): Promise<Locator> {
  await historyRows(page).filter({ hasText: project.displayName }).first().click();
  const dialog = page.getByRole("dialog", { name: "发布详情" });
  await expect(dialog.getByRole("list", { name: "七步详情" })).toBeVisible();
  return dialog;
}

/** 一份带构建命令的声明，和「让假服务器在构建那一步回非零」：切换之前就失败的发布靠这两样造。 */
const BUILD = "node build-marker.js";
const WITH_BUILD = { "nexus.deploy.json": declaration({ build: BUILD }) };
const failTheBuild = (host: string): Promise<void> =>
  setFakeScript([{ host, step: "step", commandIncludes: BUILD, outcome: "fail" }]);

/**
 * 切换之前就失败的发布（审查 D-09；规格 RL-45）：构建这一步让假服务器回非零——线上没动。结果条和行里都说
 * 「线上没动」，详情里「切回」那一行也不说「没有切回」。只要「能发一次」。
 */
export async function failedBeforeSwitch(page: Page, testInfo: TestInfo): Promise<void> {
  const attempt = String(testInfo.retry);
  const scene = await sceneOf(
    page,
    testInfo,
    "e2e-untouched",
    "切换之前就失败的工程",
    `切换之前就失败 ${stamp}-${attempt}`,
    `10.3.${attempt}.41`,
    WITH_BUILD,
  );
  await failTheBuild(scene.host);
  await openServers(page);
  const row = rowOf(page, scene.name, scene.project.displayName);
  await arm(row, "发布");
  await preflightShown(row, "发布");
  await confirm(page, row, "发布");
  const result = progress(page).getByRole("alert");
  await expect(result).toContainText("发布失败，线上没动", { timeout: 60_000 });
  await expect(result).not.toContainText("没有切回");
  // 七步：构建失败，切换起的几步都没轮到。
  await expect(steps(page).nth(1)).toContainText("失败");
  await expect(steps(page).nth(3)).toContainText("没轮到");
  await shotOf(progress(page), "d18-failed-before-switch");
  // 行里「上一次发布」跟着说。
  await expect(row).toContainText("失败，线上没动", { timeout: 15_000 });
  await setFakeScript(null);
  const dialog = await openDetail(page, scene.project);
  await expect(dialog).toContainText("没有切换，线上没动");
  await expect(dialog).not.toContainText("没有切回");
  await shot(page, "d18-detail-failed-before-switch");
  await dialog.getByRole("button", { name: "关闭" }).last().click();
}

/** 七步里的一步：写着「没跑完」，不是「在走」；记号是静态的虚线圈，没有脉动那一点。 */
async function expectNotRunning(step: Locator): Promise<void> {
  await expect(step).toContainText("没跑完");
  await expect(step).not.toContainText("在走");
  await expect(step.locator(".animate-pulse-soft")).toHaveCount(0);
  await expect(step.locator("svg[class*='circle-dashed']")).toHaveCount(1);
}

/**
 * 切换结果没有确认的发布（T-0064；规格 RL-45 勘误的 failureKind）：平台记了 unconfirmed——切换命令没有带回退出码 0，
 * 接着问「当前」指向哪又问不出来，线上换没换不知道。仓里的假服务器演不出这一种（它对切换命令要么成、要么带退出码
 * 回来），所以先真发一条失败的记录（构建那一步回非零，同 failedBeforeSwitch），再在网络的边上把它的 failureKind 改成
 * unconfirmed、原因换成平台写这一种时用的那句。三处都照记录说「没有确认」，不说「线上没动」。只要「能发一次」。
 */
export async function switchUnconfirmed(page: Page, testInfo: TestInfo): Promise<void> {
  const attempt = String(testInfo.retry);
  const scene = await sceneOf(
    page,
    testInfo,
    "e2e-unconfirmed",
    "切换结果没有确认的工程",
    `切换结果没有确认 ${stamp}-${attempt}`,
    `10.3.${attempt}.47`,
    WITH_BUILD,
  );
  const REASON = "切换的结果没有确认（连不上这台服务器）：线上可能不可用，需要人上机";
  await page.route(RELEASE_DETAIL, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      release: { projectId: string; status: string; failureKind: string };
    };
    if (body.release.projectId !== scene.project.id || body.release.status !== "failed") {
      await route.fulfill({ response });
      return;
    }
    await route.fulfill({
      response,
      json: { release: { ...body.release, failureKind: "unconfirmed", reason: REASON } },
    });
  });
  await failTheBuild(scene.host);
  await openServers(page);
  const row = rowOf(page, scene.name, scene.project.displayName);
  await arm(row, "发布");
  await preflightShown(row, "发布");
  await confirm(page, row, "发布");
  const result = progress(page).getByRole("alert");
  await expect(result).toContainText("发布失败，线上是哪一版没有确认", { timeout: 60_000 });
  await expect(result).toContainText(REASON);
  await expect(result).not.toContainText("线上没动");
  await shotOf(progress(page), "d23-switch-unconfirmed");
  await expect(row).toContainText("失败，线上没有确认", { timeout: 15_000 });
  await setFakeScript(null);
  const dialog = await openDetail(page, scene.project);
  // 「切回」那一行照记录说，不是「没有切换，线上没动」。只看这一行：详情里的日志是平台真写的，这一条记录是构建失败造出来的，
  // 日志里还带着「构建没有成，线上没动」那一句（2026-12-01 实弹：对整份详情断言「没有线上没动」就红在这里）。
  await expect(dialog.getByText("没能确认线上是哪一版，也没有切回", { exact: true })).toBeVisible();
  await expect(dialog.getByText("没有切换，线上没动", { exact: true })).toHaveCount(0);
  await shot(page, "d23-detail-switch-unconfirmed");
  await dialog.getByRole("button", { name: "关闭" }).last().click();
  await page.unroute(RELEASE_DETAIL);
}

/**
 * 被打断的发布，当时在走的那一步（审查 D-04；规格 RL-47、RL-52）。对账只改记录的状态和原因、不碰七步的行，
 * 平台死在哪一步，哪一步就一直写着 running。这里先真发一条拿到一条真记录，再在网络的边上把它改写成
 * 「被打断、构建那一步还在走」：进度区里和详情里那一步都是「没跑完」、不脉动，行里说上一次发布被打断。
 * 顺手带上平台记的 failureKind（T-0064）：被打断的记录带着它时，详情里「切回」那一行照它说。只要「能发一次」。
 */
export async function interruptedStep(page: Page, testInfo: TestInfo): Promise<void> {
  const attempt = String(testInfo.retry);
  const scene = await sceneOf(
    page,
    testInfo,
    "e2e-interrupted",
    "被打断的工程",
    `被打断 ${stamp}-${attempt}`,
    `10.3.${attempt}.42`,
  );
  await startRelease(page, scene.bindingId);
  await waitSettled(page);
  const mine = await latestOf(page, scene.project.id);
  const REASON = "平台重启时这次发布被打断了：线上还是上一版，请重新发起";
  const detail = new RegExp(`/api/v1/releases/${mine.id}$`);
  await page.route(detail, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      release: {
        status: string;
        reason: string;
        finishedAt: string;
        steps: Record<string, unknown>[];
      };
    };
    await route.fulfill({
      response,
      json: {
        release: {
          ...body.release,
          status: "interrupted",
          reason: REASON,
          failureKind: "not_switched_back",
          finishedAt: "",
          steps: body.release.steps.map((step, index) =>
            index === 1
              ? { ...step, status: "running", finishedAt: "", reason: "" }
              : index >= 2
                ? { ...step, status: "pending", startedAt: "", finishedAt: "", reason: "" }
                : step,
          ),
        },
      },
    });
  });
  // 在途清单里把它说成还在跑：没人点过发布，进度区自己盯上它，读到的却是上面那一份「被打断」。
  await page.route(RUNNING_LIST, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      releases: ReleaseRow[];
      nextCursor: string;
      hasMore: boolean;
    };
    await route.fulfill({
      response,
      json: { ...body, releases: [{ ...mine, status: "running" }, ...body.releases] },
    });
  });
  await openServers(page);
  await expect(progress(page)).toContainText(scene.project.displayName, { timeout: 20_000 });
  await expect(progress(page)).toContainText("发布被打断");
  await expect(progress(page)).toContainText(REASON);
  await expectNotRunning(steps(page).nth(1));
  await shotOf(progress(page), "d19-interrupted-step-progress");
  // 行里「上一次发布」说它被打断。
  const row = rowOf(page, scene.name, scene.project.displayName);
  await expect(row).toContainText("上一次发布：被打断", { timeout: 15_000 });
  await shotOf(row, "d19-interrupted-step-row");
  const dialog = await openDetail(page, scene.project);
  const seven = dialog.getByRole("list", { name: "七步详情" });
  await expectNotRunning(seven.getByRole("listitem").nth(1));
  await expect(seven).not.toContainText("在走");
  // 被打断的记录带着平台记的 failureKind（这里给的是 not_switched_back）：「切回」那一行照它说（T-0064）。
  await expect(dialog.getByText("没有切回", { exact: true })).toBeVisible();
  await expect(dialog.getByText("切回", { exact: true })).toBeVisible();
  await shot(page, "d19-interrupted-step-detail");
  await dialog.getByRole("button", { name: "关闭" }).last().click();
  await page.unroute(detail);
  await page.unroute(RUNNING_LIST);
}

/**
 * 确认卡已经写着不能发的原因时，服务器再拒绝一次（审查观察 (b)；规格 RL-67）。一台没填应用根目录：预检说
 * 「平台没有配齐」，卡开着、写着原因。点「确认发布」，发起那一下在网络的边上回 409——行里只有卡里那一条；
 * 再回一次 500——行里多一条红提示，带请求号。从页面到服务器一个发布都没发起。
 */
export async function refusedTwiceSaidOnce(page: Page, testInfo: TestInfo): Promise<void> {
  const attempt = String(testInfo.retry);
  const project = await ensureProject(
    page,
    `e2e-refused-${stamp}-${attempt}`,
    `卡里已经说了的工程 ${attempt}`,
  );
  await pushFiles(project.id, {
    "nexus.deploy.json": declaration(),
    "README.md": "# 卡里已经说了\n",
  });
  const name = `没填根目录 ${stamp}-${attempt}`;
  const made = await page.request.post("/api/v1/servers", { data: { name } });
  expect(made.status()).toBe(201);
  const { server } = (await made.json()) as { server: { id: string } };
  const serverId = server.id;
  const set = await page.request.put(`/api/v1/servers/${serverId}/settings`, {
    // 设置是整体替换，两个键都得带：应用根目录留空就是空串（规格 RL-17）。
    data: { connection: { user: "deploy", host: `10.3.${attempt}.45`, port: 22 }, appRoot: "" },
  });
  expect(set.status()).toBe(200);
  await ensureBinding(page, project.id, serverId);
  let reply = { status: 409, code: "deploy_server_unreachable", requestId: "req-refused-1" };
  await page.route(START_RELEASE, (route) =>
    route.fulfill({
      status: reply.status,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: reply.code, message: "服务器的字", requestId: reply.requestId },
      }),
    }),
  );
  await openServers(page);
  const row = rowOf(page, name, project.displayName);
  await arm(row, "发布");
  await preflightShown(row, "发布");
  const card = confirmCard(row, "发布");
  await expect(card.getByRole("alert")).toContainText("现在不能发布");
  await expect(card).toContainText("平台没有配齐");
  await shotOf(row, "d22-card-says-why-not");
  // 409：卡里那一条还在，行里不多一条。
  await confirmRefused(page, row);
  await expect(row).not.toContainText("正在处理", { timeout: 10_000 });
  await expect(row.getByRole("alert")).toHaveCount(1);
  await expect(row).not.toContainText("发布没有成");
  await expect(card.getByRole("alert")).toContainText("现在不能发布");
  await expect(card).toContainText("平台没有配齐");
  await shotOf(row, "d22-refused-said-once");
  // 500：照旧常显，带请求号。
  reply = { status: 500, code: "internal_error", requestId: "req-broken-1" };
  await row.getByRole("button", { name: "发布", exact: true }).click();
  await confirmRefused(page, row);
  await expect(row).toContainText("发布没有成：服务器出了问题", { timeout: 10_000 });
  await expect(row).toContainText("请求号 req-broken-1");
  await expect(row.getByRole("alert")).toHaveCount(2);
  await shotOf(row, "d22-broken-failure-shown");
  await page.unroute(START_RELEASE);
}

/** 点「确认发布」，等发起那一下的回包到了页面（按钮复原成「发布」）。 */
async function confirmRefused(page: Page, row: Locator): Promise<void> {
  const answered = page.waitForResponse((response) => START_RELEASE.test(response.url()));
  await row.getByRole("button", { name: "确认发布" }).click();
  await answered;
  await expect(row.getByRole("button", { name: "发布", exact: true })).toBeVisible({
    timeout: 10_000,
  });
}

type WalkBody = (page: Page, testInfo: TestInfo) => Promise<void>;

/** 这四条走查登记进 deploy.spec.ts 的串行组（排在「有发布在跑」那一条之前，见那边的注释）。 */
export function endingWalks(walks: typeof walk): void {
  const WALKS: readonly [string, Needs, number, WalkBody][] = [
    [
      "切换之前就失败的发布：结果条和行里都说「线上没动」，详情里不说「没有切回」（审查 D-09；规格 RL-45）",
      "once",
      120_000,
      failedBeforeSwitch,
    ],
    [
      "切换结果没有确认的发布（平台记了 unconfirmed）：结果条、绑定行、详情三处都说「没有确认」，不说「线上没动」（T-0064；规格 RL-45）",
      "once",
      120_000,
      switchUnconfirmed,
    ],
    [
      "被打断的发布：记录不在跑而某一步还写着在走——画成「没跑完」、不脉动，行里说上一次发布被打断（审查 D-04；规格 RL-47、RL-52）",
      "once",
      120_000,
      interruptedStep,
    ],
    [
      "确认卡已经写着不能发的原因时，服务器再拒绝一次，行里不多一条红提示；服务器出错的失败照旧常显（审查观察 (b)；规格 RL-67）",
      "any",
      90_000,
      refusedTwiceSaidOnce,
    ],
  ];
  // 管理员先登录（同八步里每一条开头的 openWithSession）；现场各条自己造，不用八步那一套。
  for (const [title, needs, timeoutMs, body] of WALKS)
    walks(title, needs, timeoutMs, async (page, testInfo) => {
      await signIn(page);
      await body(page, testInfo);
    });
}
