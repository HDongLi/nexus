// The deploy spec's state checks (2026-11-30, T-0053): what the page looks like in the states the eight
// steps do not reach on every machine. They run in the same serial chain as those steps (deploy.spec.ts):
// the fake server's script file is one file per run, so a second deploy spec running beside the first
// (fullyParallel is on) would overwrite it. All of it needs only "can release once":
//   - the seven health dots and the "running version differs" line (spec RL-29 to RL-31);
//   - the other looks of the confirm card: the migration preview, the card refreshing itself within
//     30 seconds after another administrator disables the binding (spec RL-35);
//   - the ending that leaves nothing to switch back to: the first release failing (spec RL-45, RL-50);
//   - the history filter and the detail dialog (spec RL-58).
// The checks about order of arrival live in deploy-timing.ts. Data goes in through the API the page itself
// reads; the looking happens on the page. Nothing here decides anything.
import { expect, type Page, type TestInfo } from "@playwright/test";
import {
  arm,
  confirm,
  confirmCard,
  declaration,
  ensureBinding,
  ensureProject,
  ensureServer,
  history,
  historyRows,
  preflightShown,
  progress,
  pushFiles,
  readBindings,
  rowOf,
  setFakeScript,
  startRelease,
  waitHealth,
  waitSettled,
} from "./deploy-kit.ts";
import { narrowShot, steps } from "./deploy-flow.ts";
import { cardOf, openServers } from "./servers-kit.ts";
import { shot, shotOf } from "./shots.ts";

const stamp = Date.now().toString(36);

/** 七种健康各一台，外加「运行的版本和发出去的不一致」那台。状态命令回什么由假服务器的编排定。 */
const DOTS: readonly {
  key: string;
  /** 服务器的名字。 */
  name: string;
  /** 卡上那一句词。 */
  word: string;
  /** 主机末尾的一格：每次尝试用自己的网段（10.3.<尝试>.<格>），上一次尝试留下的线上状态不混进来。 */
  n: number;
  /** 状态命令的标准输出（五格一行：序号、活性、自启、状态码、版本）。 */
  status?: string;
  /** 状态命令的结局。 */
  outcome?: "ok" | "fail" | "unreachable";
  health: string;
  /** 要不要先发成一次（未发布的那台不发）。 */
  deploy: boolean;
  /** 发成那一刻这台自报的版本（健康检查一步读到的，记成基准 deployedVersion）；不给就是没自报（空串）。 */
  deployed?: string;
}[] = [
  { key: "healthy", name: "健康", word: "健康", n: 1, health: "healthy", deploy: true },
  {
    key: "unhealthy",
    name: "不健康",
    word: "不健康",
    n: 2,
    status: "0\tactive\tenabled\t500\t\n",
    outcome: "ok",
    health: "unhealthy",
    deploy: true,
  },
  {
    key: "stopped",
    name: "已停止",
    word: "已停止",
    n: 3,
    status: "0\tinactive\tdisabled\t200\t\n",
    outcome: "ok",
    health: "stopped",
    deploy: true,
  },
  {
    key: "unreachable",
    name: "连不上",
    word: "连不上这台服务器",
    n: 4,
    outcome: "unreachable",
    health: "unreachable",
    deploy: true,
  },
  {
    key: "unknown",
    name: "探测出错",
    word: "探测出错",
    n: 5,
    outcome: "fail",
    health: "unknown",
    deploy: true,
  },
  {
    key: "mismatch",
    name: "版本不一致",
    word: "健康",
    n: 6,
    status: "0\tactive\tenabled\t200\tv9.9.9\n",
    outcome: "ok",
    health: "healthy",
    deploy: true,
    deployed: "v1.0.0",
  },
  { key: "fresh", name: "未发布", word: "未发布", n: 7, health: "not_deployed", deploy: false },
  { key: "disabled", name: "已停用", word: "已停用", n: 8, health: "disabled", deploy: true },
];

/**
 * 七种健康圆点各一个样子、同屏看得出来不一样（规格 RL-29、RL-30），加「运行的版本和发出去的不一致」那句
 * （规格 RL-31）。颜色、图标、一句词三重区分，不靠颜色单独表意——所以每一台都按它那一句词找到。
 */
export async function sevenHealthDots(page: Page, testInfo: TestInfo): Promise<void> {
  const attempt = String(testInfo.retry);
  const made = new Map<string, { name: string; serverId: string; bindingId: string }>();
  for (const item of DOTS) {
    const name = `${item.name} ${stamp}-${attempt}`;
    const project = await ensureProject(
      page,
      `e2e-dot-${item.key}-${stamp}-${attempt}`,
      `${item.name}的工程`,
    );
    await pushFiles(project.id, { "nexus.deploy.json": declaration(), "README.md": "# 演示\n" });
    const serverId = await ensureServer(page, name, `10.3.${attempt}.${item.n}`);
    const binding = await ensureBinding(page, project.id, serverId);
    made.set(item.key, { name, serverId, bindingId: binding.id });
  }
  // 发成了才有「线上」可探：上一次尝试留下的先等它收场，还没发成的再发。
  await waitSettled(page);
  // 「版本不一致」那句比的是现在自报的和发成那一刻记下的（规格 RL-31 的基准，2026-11-30 真机实弹后改）。假服务器的
  // 健康检查一步回的是 host.version（缺省空串），端到端只能经编排文件指挥它：发之前先让那一台在健康检查时自报 v1.0.0，
  // 之后状态探测报 v9.9.9 才对得上「不一致」。调的是造法，不是判定。
  await setFakeScript(
    DOTS.flatMap((item) =>
      item.deployed === undefined
        ? []
        : [{ host: `10.3.${attempt}.${item.n}`, step: "health", setsVersion: item.deployed }],
    ),
  );
  for (const item of DOTS) {
    const row = made.get(item.key);
    if (row === undefined || !item.deploy) continue;
    const binding = (await readBindings(page, row.serverId))[0];
    if (binding?.deployedCommit === "") await startRelease(page, row.bindingId);
  }
  await waitSettled(page);
  await setFakeScript(
    DOTS.flatMap((item) =>
      item.outcome === undefined
        ? []
        : [
            {
              host: `10.3.${attempt}.${item.n}`,
              step: "status",
              outcome: item.outcome,
              ...(item.status === undefined ? {} : { stdout: item.status }),
            },
          ],
    ),
  );
  // 探测一轮 60 秒：编排之后要等一轮才落到库里（健康、未发布不用等；已停用等下面停用那一刻）。
  for (const item of DOTS) {
    if (item.outcome === undefined || item.key === "disabled") continue;
    await waitHealth(page, made.get(item.key)?.serverId ?? "", item.health);
  }
  // 「版本不一致」那台健康本来就是健康：要等的是它自报的版本落库。
  const mismatch = made.get("mismatch");
  if (mismatch === undefined) throw new Error("没有「版本不一致」这一台");
  await expect
    .poll(async () => (await readBindings(page, mismatch.serverId))[0]?.runningVersion, {
      timeout: 100_000,
      intervals: [2000],
    })
    .toBe("v9.9.9");
  const off = made.get("disabled");
  const offBinding = off === undefined ? undefined : (await readBindings(page, off.serverId))[0];
  if (off !== undefined && offBinding?.enabled === true) {
    const disabled = await page.request.post(`/api/v1/bindings/${off.bindingId}/disable`);
    expect(disabled.status()).toBe(200);
  }
  await openServers(page);
  for (const item of DOTS) {
    const row = made.get(item.key);
    if (row === undefined) throw new Error(`没有「${item.name}」这一台`);
    await expect(cardOf(page, row.name).getByText(item.word, { exact: true })).toBeVisible({
      timeout: 15_000,
    });
  }
  await expect(cardOf(page, mismatch.name)).toContainText("运行的版本和发出去的不一致");
  // 那一句说现在的和发成那一刻的，两个都照原文显示（自报版本号的工程不再拿版本号对提交号）。
  await expect(cardOf(page, mismatch.name)).toContainText(
    "线上自报的是 v9.9.9，发成的时候是 v1.0.0",
  );
  // 视口拉高，整个清单（这一轮登记的十几张卡，按名字排）同屏截一张；截完恢复。
  await page.setViewportSize({ width: 1280, height: 3800 });
  await shot(page, "d11-seven-health-dots");
  await page.setViewportSize({ width: 1280, height: 720 });
  for (const item of DOTS) {
    const row = made.get(item.key);
    if (row !== undefined) await shotOf(cardOf(page, row.name), `d11-dot-${item.key}`);
  }
  await setFakeScript(null);
}

/** 一份带迁移的声明：平台用 git 算预告，第一次发布是迁移目录下的全部文件。 */
const MIGRATING = declaration({
  migrations: {
    dir: "migrations",
    list: "node dist/migrate.js --pending",
    apply: "node dist/migrate.js up",
  },
});

/**
 * 预检卡的另几种样子，和这台机器上也跑得到的那一种收场：
 *   - 迁移的预告列出来（规格 RL-35）；
 *   - 卡里的预检结果放了 30 秒在后台重取：别的管理员停用了这条绑定，原因自己更新成「已停用」；
 *   - 第一次发布就失败：没有上一版可切，「发布失败，没有切回」加「需要人上机」（规格 RL-45、RL-50）；
 *   - 历史按状态、按工程过滤，点开一行看七步和日志（规格 RL-58）。
 */
export async function confirmCardVariants(page: Page, testInfo: TestInfo): Promise<void> {
  const attempt = String(testInfo.retry);
  const migrations = await ensureProject(
    page,
    `e2e-mig-${stamp}-${attempt}`,
    `带迁移的工程 ${attempt}`,
  );
  await pushFiles(migrations.id, {
    "nexus.deploy.json": MIGRATING,
    "migrations/001_init.sql": "-- init\n",
    "README.md": "# 迁移\n",
  });
  const migName = `带迁移 ${stamp}-${attempt}`;
  const migServerId = await ensureServer(page, migName, `10.3.${attempt}.10`);
  const mig = await ensureBinding(page, migrations.id, migServerId);
  if (!mig.enabled) await page.request.post(`/api/v1/bindings/${mig.id}/enable`);
  const failing = await ensureProject(
    page,
    `e2e-fail-${stamp}-${attempt}`,
    `首发失败的工程 ${attempt}`,
  );
  await pushFiles(failing.id, {
    "nexus.deploy.json": declaration(),
    "README.md": "# 首发\n",
  });
  const failName = `首发失败 ${stamp}-${attempt}`;
  await ensureBinding(page, failing.id, await ensureServer(page, failName, `10.3.${attempt}.11`));
  await waitSettled(page);
  // 健康检查挂到它 60 秒的时限：第一次发布没有上一版，收场是「没有切回」。
  await setFakeScript([{ host: `10.3.${attempt}.11`, step: "health", outcome: "timeout" }]);
  await openServers(page);

  const migRow = rowOf(page, migName, migrations.displayName);
  await arm(migRow, "发布");
  await preflightShown(migRow, "发布");
  const migCard = confirmCard(migRow, "发布");
  await expect(migCard).toContainText("预检通过，可以发布");
  // 有待执行的迁移：那一栏下面列出来（规格 RL-35 的预告）。
  await expect(migCard).toContainText("migrations/001_init.sql");
  await shotOf(cardOf(page, migName), "d12-preflight-migrations-preview");
  // 别的管理员停用了这条绑定：卡里的预检结果放了 30 秒就在后台重取，原因自己更新，按钮跟着点不动。
  const off = await page.request.post(`/api/v1/bindings/${mig.id}/disable`);
  expect(off.status()).toBe(200);
  await expect(migCard).toContainText("这条绑定已停用", { timeout: 45_000 });
  await expect(migRow.getByRole("button", { name: "发布", exact: true })).toBeDisabled();
  await shotOf(cardOf(page, migName), "d12-preflight-disabled-after-refresh");
  const on = await page.request.post(`/api/v1/bindings/${mig.id}/enable`);
  expect(on.status()).toBe(200);
  await migCard.getByRole("button", { name: "收起确认卡" }).click();

  const failRow = rowOf(page, failName, failing.displayName);
  await arm(failRow, "发布");
  await preflightShown(failRow, "发布");
  await confirm(page, failRow, "发布");
  await expect(steps(page).nth(5)).toContainText("在走", { timeout: 40_000 });
  await expect(progress(page)).toContainText("正在健康检查");
  // 进度区在页首，这一行在清单很下面：单截进度区那一块。
  await shotOf(progress(page), "d13-first-release-health-waiting");
  await expect(progress(page)).toContainText("发布失败，没有切回", { timeout: 90_000 });
  await expect(progress(page)).toContainText("需要人上机");
  await shotOf(progress(page), "d13-first-release-failed-not-switched-back");
  // 行里「上一次发布」跟着说。
  await expect(failRow).toContainText("失败，没有切回");
  await shotOf(failRow, "d13-row-after-first-release-failed");
  await setFakeScript(null);

  // 历史：按状态过滤只剩失败的那几条；按工程过滤到一个没发过的工程，是空的那句。
  await history(page).getByLabel("状态", { exact: true }).selectOption("failed");
  const failed = historyRows(page);
  await expect(failed.filter({ hasText: failing.displayName })).toBeVisible({ timeout: 15_000 });
  await expect(failed.filter({ hasNotText: "失败" })).toHaveCount(0);
  await history(page).getByLabel("工程", { exact: true }).selectOption(migrations.id);
  await expect(history(page)).toContainText("没有符合条件的发布记录");
  await shot(page, "d14-history-filter-empty");
  await history(page).getByLabel("工程", { exact: true }).selectOption("");
  await history(page).scrollIntoViewIfNeeded();
  await shot(page, "d14-history-filter-failed");
  // 点开一行：七步（名字、结局、时刻、原因）和日志。对话框比 720 高的视口长（日志在下面）：
  // 打开之前把视口拉高，整张对话框都截得进去；关掉之后恢复。
  await page.setViewportSize({ width: 1280, height: 1600 });
  await failed.filter({ hasText: failing.displayName }).first().click();
  const dialog = page.getByRole("dialog", { name: "发布详情" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("list", { name: "七步详情" })).toContainText("失败");
  await expect(dialog.getByLabel("发布日志")).toContainText("健康检查", { timeout: 15_000 });
  await shot(page, "d14-release-detail-dialog");
  // 对话框里有两个「关闭」（右上角的叉和底下那个），点底下那个。
  await dialog.getByRole("button", { name: "关闭" }).last().click();
  await page.setViewportSize({ width: 1280, height: 720 });
  await history(page).getByLabel("状态", { exact: true }).selectOption("");
  // 窄屏：有记录的历史、三个过滤都不横向滚动。
  await narrowShot(page, "d14-history-narrow-430", history(page));
}
