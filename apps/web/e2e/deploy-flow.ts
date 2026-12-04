// The deploy spec's own scenario (2026-11-30, T-0053): this run's project and server, the setup step every
// test opens with, advancing the default branch through the queue, and the locators that depend on them.
// Split off from deploy.spec.ts (and from deploy-kit.ts, which knows no scenario) for the same reason as
// queue-kit.ts: the 400-line ceiling on the spec.
import {
  expect,
  test,
  type Browser,
  type Locator,
  type Page,
  type TestInfo,
} from "@playwright/test";
import { ACCOUNTS } from "./accounts.ts";
import {
  arm,
  bindProject,
  canReleaseAgain,
  canReleaseOnce,
  confirmCard,
  createProject,
  declaration,
  ensureProject,
  historyRows,
  preflightShown,
  progress,
  pushFiles,
  readBindings,
  readReleases,
  registerDeployable,
  rollbackFacts,
  rowOf,
  rowsOf,
  SKIP_LINKS,
  SKIP_REPLACE,
  type DeployProject,
} from "./deploy-kit.ts";
import {
  expectFitsHorizontally,
  expectNoAdmin,
  openServers,
  openServersAs,
  readServers,
  registerServer,
} from "./servers-kit.ts";
import { shot } from "./shots.ts";
import { signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

const stamp = Date.now().toString(36);

/** 这一轮（这一次尝试）的现场：第一步建好，后面的用例接着用。 */
export const scene: { project: DeployProject; serverName: string; head: string; host: string } = {
  project: { id: "", slug: "", displayName: "" },
  serverName: "",
  head: "",
  host: "",
};

/**
 * 建这一轮自己的工程（推进一份部署声明）、登记一台并验证连接、把工程加进这台。
 * 幂等（重试不重置后端数据）：上一次尝试留下的同名工程、同名的服务器直接复用。
 */
export async function setup(page: Page, testInfo: TestInfo): Promise<void> {
  const attempt = String(testInfo.retry);
  const slug = `e2e-deploy-${stamp}-${attempt}`;
  const displayName = `发布演示工程 ${attempt}`;
  const project = await ensureProject(page, slug, displayName);
  const head = await pushFiles(project.id, {
    "nexus.deploy.json": declaration(),
    "README.md": "# 发布演示\n",
  });
  const serverName = `发布演示机 ${stamp}-${attempt}`;
  await openServers(page);
  // 每次尝试用自己的主机：假服务器的线上状态按主机存，上一次尝试留下的「当前」不混进来。
  const host = `10.0.0.${String(Number(attempt) + 1)}`;
  const servers = await readServers(page);
  if (servers.every((server) => server.name !== serverName)) {
    await registerDeployable(page, serverName, host);
  }
  const serverId = (await readServers(page)).find((server) => server.name === serverName)?.id;
  if (serverId === undefined) throw new Error(`清单里没有「${serverName}」`);
  if ((await readBindings(page, serverId)).every((item) => item.projectId !== project.id))
    await bindProject(page, serverName, `${displayName} · ${slug}`);
  scene.project = project;
  scene.serverName = serverName;
  scene.head = head;
  scene.host = host;
}

/** 登录、建现场、回到服务器页，等到这一行在。 */
export async function openWithSession(page: Page, testInfo: TestInfo): Promise<void> {
  await signIn(page);
  await setup(page, testInfo);
  await openServers(page);
  await expect(row(page)).toBeVisible();
}

export const row = (page: Page) => rowOf(page, scene.serverName, scene.project.displayName);
export const deployedCode = (page: Page) => row(page).locator("code").first();
export const steps = (page: Page) =>
  progress(page).getByRole("list", { name: "七步" }).getByRole("listitem");

export type Needs = "any" | "once" | "again";

/**
 * 一条走查：声明它要哪种能力、给足时限、全程盯着脚本异常和原生弹窗。
 * 2026-12-01（T-0063）从 deploy.spec.ts 挪到这里：那张表贴着 400 行，新加的走查要在别的文件里登记。
 */
export function walk(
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
export const succeeded = (page: Page): Promise<void> =>
  expect(progress(page).getByRole("status")).toContainText("发布成功", { timeout: 60_000 });
export const historySays = (page: Page, word: string): Promise<void> =>
  expect(
    historyRows(page).filter({ hasText: scene.project.displayName }).filter({ hasText: word }),
  ).toBeVisible({ timeout: 15_000 });

/**
 * 回退的目标提交（规格 RL-55「不是当前这个」）：这条绑定此刻在线上的提交，加最近一条成功、而提交不等于它的发布。
 * 都按接口读，和后端预检是同一个算法（modules/deploy/preflight.ts 的 rollbackTarget）。没有上一版回空串。
 * 不拿 scene.head 当「线上的」：setup 每一步都把它换成默认分支此刻的最新提交，上一步推过「第三版」之后，
 * 那是健康检查没过的那一个。2026-11-30 持续集成 #54 实弹：走查把线上的提交认成了它，算出的目标就是线上这个；
 * 回退其实退对了（行上是上一次发成的那个），红的是断言。
 */
export async function rollbackTarget(page: Page): Promise<string> {
  const serverId =
    (await readServers(page)).find((server) => server.name === scene.serverName)?.id ?? "";
  const binding = (await readBindings(page, serverId)).find(
    (item) => item.projectId === scene.project.id,
  );
  const online = binding?.deployedCommit ?? "";
  const releases = await readReleases(page, `?projectId=${scene.project.id}&status=succeeded`);
  return releases.find((item) => item.commit !== online)?.commit ?? "";
}

/**
 * 回退成功之后：先对接口——这条绑定的发成提交必须是目标，不对就把所有绑定和发布记录摊开在断言的话里；
 * 再看行里那一个，给到 10 秒（清单 5 秒一轮，收场那一刻还会作废重取一次）。这一步在 Windows 开发机上跑不了
 * （改名盖不住已有的符号链接），读错了只能靠持续集成把现场摊开（2026-11-30 持续集成 #54）。
 */
export async function rolledBackTo(page: Page, target: string): Promise<void> {
  const wanted = `["${scene.project.id}","${target.slice(0, 7)}"`;
  const facts = await rollbackFacts(page);
  expect(facts.includes(wanted), facts).toBe(true);
  await expect
    .poll(async () => (await deployedCode(page).textContent()) ?? "", { timeout: 10_000 })
    .toBe(target.slice(0, 7));
}

/** 用队列推进默认分支：入队一条带 FAKE_COMMIT 的任务（假助手提交、队列合入），等到任务收场。 */
export async function advanceThroughQueue(page: Page, needle: string): Promise<void> {
  const enqueued = await page.request.post(`/api/v1/projects/${scene.project.id}/queue/tasks`, {
    data: { text: `${needle}：FAKE_COMMIT 把活做完` },
  });
  expect([200, 201]).toContain(enqueued.status());
  await expect
    .poll(
      async () => {
        const tasks = await page.request.get(`/api/v1/projects/${scene.project.id}/queue/tasks`);
        return ((await tasks.json()) as { tasks: { status: string; text: string }[] }).tasks.some(
          (task) => task.text.includes(needle) && task.status === "done",
        );
      },
      { timeout: 120_000, intervals: [1000] },
    )
    .toBe(true);
}

/**
 * 把一个工程绑到一台服务器，点第一下「发布」，等预检回来，断言确认卡说「现在不能发布」和那一句原因。
 * 回确认卡（调用方截图、收起）。
 */
export async function expectCannotDeploy(
  page: Page,
  serverName: string,
  target: Pick<DeployProject, "displayName" | "slug">,
  reason: string,
): Promise<void> {
  await bindProject(page, serverName, `${target.displayName} · ${target.slug}`);
  const bound = rowOf(page, serverName, target.displayName);
  await arm(bound, "发布");
  await preflightShown(bound, "发布");
  const card = confirmCard(bound, "发布");
  await expect(card.getByRole("alert")).toContainText("现在不能发布");
  await expect(card).toContainText(reason);
}

/**
 * 430 像素：等侧栏整个滑出窗口再量，页面和内容区都不横向滚动（AGENTS.md「界面怎么写」），截一张，再恢复。
 * lookAt（可省）：截之前滚到这一块——页面比视口长时，默认停在页首，看不到它在窄屏下的样子。
 */
export async function narrowShot(page: Page, name: string, lookAt?: Locator): Promise<void> {
  await page.setViewportSize({ width: 430, height: 860 });
  await expect
    .poll(async () => (await page.locator("aside").first().boundingBox())?.x ?? 0, {
      timeout: 10_000,
    })
    .toBeLessThanOrEqual(-240);
  await expectFitsHorizontally(page);
  if (lookAt !== undefined) await lookAt.scrollIntoViewIfNeeded();
  await shot(page, name);
  await page.setViewportSize({ width: 1280, height: 720 });
}

/**
 * 预检不能发的几种原因逐条常显在确认卡里（规格 RL-35、RL-67）：没有声明、声明不合形、平台没配齐（没填应用根目录）、
 * 连不上。「绑定已停用」从页面上点不到（停用的行发布按钮点不动），「有发布还在跑」要一条挂在半路的发布，
 * 都不在走查里；七个码的说法由单元测试钉着（apps/web/src/lib/deploy.test.ts）。
 */
export async function cannotDeployReasons(
  page: Page,
  attempt: string,
  stamp: string,
): Promise<void> {
  // 没有声明、声明不合形：各建一个工程。
  const bare = await createProject(
    page,
    `e2e-nodecl-${stamp}-${attempt}`,
    `没有声明的工程 ${attempt}`,
  );
  const broken = await createProject(
    page,
    `e2e-baddecl-${stamp}-${attempt}`,
    `声明不合形的工程 ${attempt}`,
  );
  await pushFiles(broken.id, {
    "nexus.deploy.json": JSON.stringify({ port: 8080 }),
    "README.md": "# 缺启动命令\n",
  });
  await expectCannotDeploy(
    page,
    scene.serverName,
    bare,
    "要发的提交里没有部署声明 nexus.deploy.json",
  );
  await shot(page, "d09-preflight-declaration-missing");
  await expectCannotDeploy(page, scene.serverName, broken, "要发的提交里部署声明不合形");
  await shot(page, "d09-preflight-declaration-invalid");
  // 平台没配齐：一台没填应用根目录的。连不上：主机名 unreachable. 开头，假执行器演连不上。
  // 这两种都拿带声明的那个工程（第一步建的）：后端本地有原因就不再连远端（modules/deploy/preflight.ts 的申报偏离），
  // 拿没有声明的工程去试，原因永远只有「没有声明」那一条（2026-11-30 端到端实弹：第三轮卡在连不上那一格）。
  const noRoot = `没填根目录的 ${stamp}-${attempt}`;
  await registerServer(page, {
    name: noRoot,
    user: "deploy",
    host: `10.0.2.${attempt}`,
    port: "22",
  });
  await expectCannotDeploy(page, noRoot, scene.project, "平台没有配齐");
  await shot(page, "d09-preflight-unconfigured");
  const lost = `连不上的机器 ${stamp}-${attempt}`;
  await registerServer(page, {
    name: lost,
    user: "deploy",
    host: "unreachable.example.com",
    port: "22",
    appRoot: "/srv/apps",
  });
  await expectCannotDeploy(page, lost, scene.project, "连不上这台服务器");
  await shot(page, "d09-preflight-unreachable");
}

/**
 * 两步确认和预检怎么拼在一起（规格 RL-67；设计 06b「页面」）：预检在取的时候按钮按住不复原（复原的计时从预检
 * 结果显示出来那一刻起算）；复原之后卡还在；再点一下「发布」用卡里的内容立刻重新进入确认态。
 * 预检在这里被演成 9 秒才回（真后端一瞬就回，按住的窗口量不出来）。2026-12-01（T-0066）从 4.5 秒改成 9 秒：
 * 复原的窗口从 3 秒成了 8 秒（规格 A-72、RL-67 勘误），预检不演得比窗口长，就看不到「窗口过了按钮还按着」；
 * 9 秒仍在预检 10 秒的时限内（规格 RL-35）。
 */
export async function confirmHeldWhilePreflight(page: Page): Promise<void> {
  let delay = true;
  const pattern = /\/api\/v1\/bindings\/[^/]+\/releases\/preflight/;
  await page.route(pattern, async (route) => {
    // 预检至多 10 秒（规格 RL-35）：这里演 9 秒才回。
    if (delay) await new Promise((resolve) => setTimeout(resolve, 9000));
    await route.continue();
  });
  const publish = row(page).getByRole("button", { name: "发布", exact: true });
  const armed = row(page).getByRole("button", { name: "确认发布" });
  const card = confirmCard(row(page), "发布");
  await publish.click();
  await expect(card).toContainText("正在预检");
  // 过了复原的 8 秒还在确认态（预检没到，计时按住）。这里只能等：断言的是「过了这么久还没有复原」。
  await page.waitForTimeout(8600);
  await expect(armed).toBeVisible();
  await shot(page, "d10-confirm-held-while-preflight");
  await preflightShown(row(page), "发布");
  await expect(card).toContainText("预检通过，可以发布");
  delay = false;
  // 结果显示出来那一刻起算 8 秒，到点复原；卡常驻不收起。
  await expect(publish).toBeVisible({ timeout: 15_000 });
  await expect(card).toBeVisible();
  await shot(page, "d10-confirm-reset-card-stays");
  // 再点一下「发布」：用卡里的内容立刻重新进入确认态，不重取。
  await publish.click();
  await expect(armed).toBeVisible();
  await expect(card).not.toContainText("正在预检");
  await expect(card).toContainText("预检通过，可以发布");
  await page.unroute(pattern);
  // 从头到尾没点第二下：什么都没有发起。
  await expect(publish).toBeVisible({ timeout: 15_000 });
  expect(await readReleases(page, `?projectId=${scene.project.id}`)).toHaveLength(0);
}

/**
 * 第八步（规格 RL-34、RL-05）：非管理员看得到这页和自己看得见的服务器，发布按钮在、没有管理的按钮；
 * 看不见这个工程的账号，那台服务器卡里没有这一行。两个账号各开自己的浏览器上下文（顶不掉管理员的会话）。
 */
export async function colleagueAndOutsider(
  browser: Browser,
  page: Page,
  testInfo: TestInfo,
): Promise<void> {
  await openWithSession(page, testInfo);
  const attempt = String(testInfo.retry);
  const colleague = {
    username: `e2e_deploy_mate_${stamp}_${attempt}`,
    password: "colleague-password-1",
  };
  const made = await page.request.post("/api/v1/users", { data: colleague });
  expect([200, 201]).toContain(made.status());
  // 同事建自己的工程：他看得见的只有自己建的（规格 P-38）；管理员把它绑到这台。
  const base = new URL(page.url()).origin;
  const first = await openServersAs(browser, base, colleague);
  const theirs = await createProject(
    first.page,
    `e2e-deploy-theirs-${stamp}-${attempt}`,
    `同事的工程 ${attempt}`,
  );
  await first.close();
  await bindProject(page, scene.serverName, `${theirs.displayName} · ${theirs.slug}`);
  const mate = await openServersAs(browser, base, colleague);
  await expectNoAdmin(mate.page, mate.sent);
  const mateRow = rowOf(mate.page, scene.serverName, theirs.displayName);
  await expect(mateRow.getByRole("button", { name: "发布", exact: true })).toBeEnabled();
  // 管理员的工程他看不见：那台服务器卡里没有那一行。
  await expect(
    rowsOf(mate.page, scene.serverName)
      .getByRole("listitem")
      .filter({ hasText: scene.project.displayName }),
  ).toHaveCount(0);
  await shot(mate.page, "d08-colleague-sees-own-row-only");
  await mate.close();
  const outsider = await openServersAs(browser, base, ACCOUNTS.other);
  await expectNoAdmin(outsider.page, outsider.sent);
  await expect(
    outsider.page.getByRole("list", { name: `${scene.serverName}上的工程` }),
  ).toHaveCount(0);
  await shot(outsider.page, "d08-outsider-sees-no-row");
  await outsider.close();
}
