// The clone address and the access tokens page the way a colleague uses them (design 07「端到端」, spec GA-35,
// T-0075): the address and its copy button on the project page; a token from the account menu with its secret shown
// once; a real `git` cloning the very address the page shows, committing, pushing; the detail page showing that
// commit; the token's last-used time; revoking with two clicks and the next push refused (401); an outsider with a
// token of his own getting "not found" (404). Plus what the page says when the list cannot be fetched, and the
// narrow window. And not once a native dialog.
//
// Parallel isolation (the rule from 2026-12-02): spec files run in parallel and share one backend. The project and
// the tokens this spec creates carry this run's stamp and are removed again in afterAll, which runs even when a
// failed test makes the serial group skip the rest. ACCOUNTS.other only ever signs in, builds a token of his own
// and asserts he cannot see the project: he is never put into a group and never handed anything.
import { expect, test } from "@playwright/test";
import { ACCOUNTS } from "./accounts.ts";
import {
  GitWork,
  SECRET_SHAPE,
  cleanupTokensAs,
  cloneAddress,
  clonePanel,
  createToken,
  gitStatusWith,
  newTokenCard,
  openAccessTokens,
  openAccessTokensAs,
  openProject,
  readTokens,
  rowOf,
  stubClipboard,
  tokenList,
} from "./git-access-kit.ts";
import { expectFitsHorizontally } from "./servers-kit.ts";
import { shot } from "./shots.ts";
import { signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

// No trace for this file. The suite keeps one on failure (playwright.config.ts), and a trace is a snapshot of the
// page: the one-time card with a token's secret would be written to disk under test-results/. The secret is to
// stay in the test process's memory (2026-12-03). For the same reason no screenshot is taken while that card shows.
test.use({ trace: "off" });

// The stamp keeps names unique even if a leftover database from an earlier run is still around.
const suffix = Date.now().toString(36);
const slug = `e2e-git-${suffix}`;
const displayName = "克隆演示工程";
const tokenName = `台式机 ${suffix}`;
const narrowTokenName = `窄屏建的 ${suffix}`;
const otherTokenName = `同事的令牌 ${suffix}`;
const commitMessage = `端到端推送 ${suffix}`;

/** 这一场建的、收尾要清的东西。 */
let projectId = "";
/** 页面上显示的克隆地址（第 1 步从页面上读来；后面每一步克隆、推送用的都是它）。 */
let address = "";
let commitId = "";
/** 令牌的原文：只在测试进程的内存里，不写文件、不打日志。断言一律写成布尔，失败时输出里不会带出它。 */
let secret = "";
let otherSecret = "";
let work: GitWork | null = null;
const myTokens: string[] = [];
const otherTokens: string[] = [];

/** 前面克隆下来的工作区；上一步没成（串行组里不会走到这里）就明说。 */
function workingCopy(): GitWork {
  if (work === null) throw new Error("上一步的克隆没有成，没有工作区");
  return work;
}

test.describe.serial("克隆与推送（访问令牌）", () => {
  test("工程详情：看得到克隆地址和复制按钮；点「复制」有反馈，写进去的就是这个地址（规格 GA-34、GA-35 第 1 步）", async ({
    page,
  }) => {
    const clean = watchForMistakes(page);
    const copied = await stubClipboard(page);
    await signIn(page);
    // 建一个自己的工程（真接口建；工程页的对话框别的用例走过）。重试时上一次的还在库里，有就复用。
    const listed = await page.request.get("/api/v1/projects");
    expect(listed.status()).toBe(200);
    const existing = (
      (await listed.json()) as { projects: { slug: string; id: string }[] }
    ).projects.find((project) => project.slug === slug);
    if (existing === undefined) {
      const made = await page.request.post("/api/v1/projects", { data: { slug, displayName } });
      expect(made.status()).toBe(201);
      projectId = ((await made.json()) as { project: { id: string } }).project.id;
    } else projectId = existing.id;

    await openProject(page, projectId);
    // 地址是页面自己的源加 /git/<短名>.git：页面的源就是这套端到端里页面服务器的源，/git 经它转给后端。
    const origin = new URL(page.url()).origin;
    address = `${origin}/git/${slug}.git`;
    await expect(cloneAddress(page)).toHaveText(address);
    // 一句「口令处填访问令牌」，链到访问令牌页。
    await expect(clonePanel(page)).toContainText("口令处填访问令牌");
    await expect(clonePanel(page).getByRole("link", { name: "访问令牌" })).toHaveAttribute(
      "href",
      "/access-tokens",
    );
    const copy = clonePanel(page).getByRole("button", { name: "复制", exact: true });
    await expect(copy).toBeVisible();
    await copy.click();
    await expect(
      clonePanel(page).getByRole("button", { name: "已复制", exact: true }),
    ).toBeVisible();
    expect((await copied()) === address, "复制钮交出去的就是页面上显示的地址").toBe(true);
    await shot(page, "git-01-clone-panel");
    clean();
  });

  test("令牌页：清单拉取失败如实说，不冒充「还没有」", async ({ page }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await page.route(/\/api\/v1\/access-tokens$/, (route) => route.abort());
    await page.goto("/access-tokens");
    await expect(page.getByText("令牌清单拉取失败")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("还没有访问令牌。")).toHaveCount(0);
    await page.unroute(/\/api\/v1\/access-tokens$/);
    clean();
  });

  test("账号菜单进访问令牌页；新建：空名字不发请求、太长的照服务器的话说；建成了原文显示出来、写明只显示一次（规格 GA-29、GA-33、GA-35 第 2 步）", async ({
    page,
  }) => {
    const clean = watchForMistakes(page);
    const copied = await stubClipboard(page);
    await signIn(page);
    await page.getByRole("button", { name: new RegExp(ACCOUNTS.main.username) }).click();
    // 和「修改口令」并列的一项。
    await expect(page.getByRole("menuitem", { name: "修改口令" })).toBeVisible();
    await page.getByRole("menuitem", { name: "访问令牌" }).click();
    await page.waitForURL((url) => url.pathname === "/access-tokens");
    await expect(page.getByRole("heading", { level: 1, name: "访问令牌" })).toBeVisible();
    await expect(page.getByRole("menuitem")).toHaveCount(0);

    const creates: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().endsWith("/api/v1/access-tokens"))
        creates.push(request.url());
    });
    const create = page.getByRole("button", { name: "新建", exact: true });
    const name = page.getByLabel("名字", { exact: true });
    await expect(page.getByText("64 个字符以下")).toBeVisible();

    // 空名字：页面自己拦（明显的不合），不发请求。
    await create.click();
    await expect(page.getByRole("alert")).toHaveText("请给令牌起个名字");
    expect(creates).toEqual([]);
    // 太长的名字：页面不判，交给服务器；它的 400 照它的话常显在表单下面，清单不多一行。
    await name.fill("长".repeat(70));
    await create.click();
    await expect(page.getByRole("alert")).toContainText("提交的内容不合法", { timeout: 15_000 });
    expect(creates).toHaveLength(1);
    await expect(newTokenCard(page)).toHaveCount(0);
    const before = (await readTokens(page)).length;

    // 正经建一个。
    await name.fill(tokenName);
    await create.click();
    const card = newTokenCard(page);
    await expect(card).toBeVisible({ timeout: 15_000 });
    await expect(card).toContainText("只显示这一次，关掉就再也看不到。");
    await expect(card).toContainText("Git 问口令时填它，用户名随意。");
    const shown = (await card.locator("code").innerText()).trim();
    expect(SECRET_SHAPE.test(shown), "原文的形状：nexus_ 加 43 个 base64url 字符").toBe(true);
    secret = shown;
    // 卡上的一键复制：复制钮交出去的就是原文。
    await card.getByRole("button", { name: "复制", exact: true }).click();
    await expect(card.getByRole("button", { name: "已复制", exact: true })).toBeVisible();
    expect((await copied()) === secret, "复制钮交出去的就是原文").toBe(true);
    // 输入框清空了，上一次的失败提示不再显示。
    await expect(name).toHaveValue("");
    await expect(page.getByText("提交的内容不合法")).toHaveCount(0);
    // 清单同时重取：这一行在，新的在前，还没用过。
    const row = rowOf(page, tokenName);
    await expect(row).toBeVisible({ timeout: 15_000 });
    await expect(row).toContainText("还没用过");
    await expect(row).toContainText(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
    await expect(tokenList(page).locator("li").first()).toContainText(tokenName);
    const mine = (await readTokens(page)).filter((item) => item.name === tokenName);
    expect(mine).toHaveLength(1);
    expect((await readTokens(page)).length).toBe(before + 1);
    myTokens.push(mine[0]?.id ?? "");

    // 原文不进任何存储：本地存储里没有它。刷新就没了：卡不在了，整页里再也找不到原文。
    const stored = await page.evaluate(() =>
      JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }),
    );
    expect(stored.includes(secret), "本地存储里不该有原文").toBe(false);
    await page.reload();
    await expect(rowOf(page, tokenName)).toBeVisible({ timeout: 15_000 });
    await expect(newTokenCard(page)).toHaveCount(0);
    expect((await page.content()).includes(secret), "刷新后页面上不该再有原文").toBe(false);
    await shot(page, "git-02-tokens-list");
    clean();
  });

  test("用这个令牌克隆页面上显示的地址：成功，一条提交、当前分支 main（规格 GA-01、GA-35 第 3 步）", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const clean = watchForMistakes(page);
    await signIn(page);
    await openProject(page, projectId);
    const shown = (await cloneAddress(page).innerText()).trim();
    expect(shown).toBe(address);
    work = await GitWork.clone(shown, secret);
    expect(await work.branch()).toBe("main");
    expect(await work.commitCount()).toBe("1");
    clean();
  });

  test("提交、推送 main：成功（规格 GA-35 第 4 步）", async () => {
    test.setTimeout(120_000);
    commitId = await workingCopy().commit(commitMessage);
    await workingCopy().push(secret);
  });

  test("刷新工程详情：最新提交就是刚推的那一条（规格 GA-35 第 5 步）", async ({ page }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await openProject(page, projectId);
    // 编号只显示前八位，悬停给全的（同工程页的用例）。
    const commit = page.locator('dt:has-text("编号") + dd code span');
    await expect(commit).toHaveText(commitId.slice(0, 8));
    await expect(commit).toHaveAttribute("title", commitId);
    await expect(page.locator('dt:has-text("标题") + dd')).toHaveText(commitMessage);
    clean();
  });

  test("令牌页：这个令牌的上次用的时间有了，不再是「还没用过」（规格 GA-32、GA-35 第 6 步）", async ({
    page,
  }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await openAccessTokens(page);
    const row = rowOf(page, tokenName);
    await expect(row).toBeVisible();
    await expect(row).not.toContainText("还没用过");
    await expect(row).toContainText(/上次用 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
    const mine = (await readTokens(page)).find((item) => item.name === tokenName);
    expect(mine?.lastUsedAt ?? null).not.toBeNull();
    clean();
  });

  test("窄窗口：清单折成一列、页面不横向滚动；原文卡不撑宽、「我记下了」收起；两下吊销（规格 GA-33）", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 430, height: 760 });
    const clean = watchForMistakes(page);
    await signIn(page);
    await openAccessTokens(page);
    await expectFitsHorizontally(page);
    const row = rowOf(page, tokenName);
    await expect(row).toBeVisible();
    // 折成一列：吊销按钮在名字下面，不在名字右边；左缘和名字对齐。
    const [nameBox, revokeBox] = await Promise.all([
      row.getByText(tokenName, { exact: true }).boundingBox(),
      row.getByRole("button", { name: "吊销", exact: true }).boundingBox(),
    ]);
    expect(nameBox).not.toBeNull();
    expect(revokeBox).not.toBeNull();
    expect((revokeBox?.y ?? 0) >= (nameBox?.y ?? 0) + 32, "吊销按钮要在名字下面").toBe(true);
    expect(Math.abs((revokeBox?.x ?? 0) - (nameBox?.x ?? 0)) <= 1, "吊销按钮和名字左缘对齐").toBe(
      true,
    );

    // 新建也放得下：原文 49 个字符，窄屏里折行，不撑宽页面。
    const narrowSecret = await createToken(page, narrowTokenName);
    const card = newTokenCard(page);
    await expect(card).toContainText("只显示这一次");
    await expectFitsHorizontally(page);
    await card.getByRole("button", { name: "我记下了" }).click();
    await expect(card).toHaveCount(0);
    expect((await page.content()).includes(narrowSecret), "收起之后页面上不该再有原文").toBe(false);
    const narrow = (await readTokens(page)).find((item) => item.name === narrowTokenName);
    expect(narrow).toBeDefined();
    myTokens.push(narrow?.id ?? "");

    // 两下吊销：第一下按钮变样（按下的状态、字换了）、后果常显，这一行还在；第二下才生效。
    const narrowRow = rowOf(page, narrowTokenName);
    await narrowRow.getByRole("button", { name: "吊销", exact: true }).click();
    const again = narrowRow.getByRole("button", { name: "再点一次确认" });
    await expect(again).toHaveAttribute("aria-pressed", "true");
    await expect(narrowRow).toContainText("吊销之前");
    await expect(narrowRow).toBeVisible();
    await again.click();
    await expect(rowOf(page, narrowTokenName)).toHaveCount(0, { timeout: 15_000 });
    await expectFitsHorizontally(page);
    await shot(page, "git-03-narrow");
    clean();
  });

  test("两下吊销：第一下按钮变样、这一行还在；第二下才生效；之后再推被拒，端点回 401（规格 GA-10、GA-31、GA-35 第 7 步）", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const clean = watchForMistakes(page);
    await signIn(page);
    await openAccessTokens(page);
    const row = rowOf(page, tokenName);
    await row.getByRole("button", { name: "吊销", exact: true }).click();
    const again = row.getByRole("button", { name: "再点一次确认" });
    await expect(again).toHaveAttribute("aria-pressed", "true");
    await expect(row).toContainText("吊销之前");
    await expect(row).toBeVisible();
    await shot(page, "git-04-revoke-armed");
    await again.click();
    await expect(rowOf(page, tokenName)).toHaveCount(0, { timeout: 15_000 });
    const left = await readTokens(page);
    expect(left.some((item) => myTokens.includes(item.id))).toBe(false);

    // 再推：git 拒了；端点对这把令牌回 401（状态码不随 git 的版本和平台变，git 的原话会）。
    await workingCopy().commit(`吊销之后的推送 ${suffix}`);
    const said = await workingCopy().pushExpectingRefusal(secret);
    expect(said.length > 0, "git 要说点什么").toBe(true);
    expect(/401|Authentication|Username|terminal prompts/i.test(said), `git 说的话：${said}`).toBe(
      true,
    );
    expect(await gitStatusWith(page, address, secret)).toBe(401);
    clean();
  });

  test("看不见这个工程的同事：建自己的令牌，克隆：找不到仓库，端点回 404（规格 GA-13、GA-35 第 8 步）", async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const base = test.info().project.use.baseURL;
    expect(base).toBeDefined();
    // 只登录、只断言他什么都看不见：不把他拉进组、不给他任何东西（并行隔离规矩）。
    const other = await openAccessTokensAs(browser, base ?? "", ACCOUNTS.other);
    try {
      // 他的清单是空的（他没有令牌），清单里没有甲的那一条。
      await expect(other.page.getByText("还没有访问令牌。")).toBeVisible();
      await expect(rowOf(other.page, tokenName)).toHaveCount(0);
      // 工程详情页对他是「不存在」。
      await other.page.goto(`/projects/${projectId}`);
      await expect(other.page.getByText("这个工程不存在，或者你看不到它。")).toBeVisible({
        timeout: 15_000,
      });
      // 建自己的令牌，用它克隆页面上显示的那个地址。
      await other.page.goto("/access-tokens");
      otherSecret = await createToken(other.page, otherTokenName);
      const his = (await readTokens(other.page)).find((item) => item.name === otherTokenName);
      expect(his).toBeDefined();
      otherTokens.push(his?.id ?? "");
      const said = await GitWork.tryClone(address, otherSecret);
      expect(/not found|404/i.test(said), `git 说的话：${said}`).toBe(true);
      expect(await gitStatusWith(other.page, address, otherSecret)).toBe(404);
    } finally {
      await other.close();
    }
  });

  test.afterAll(async ({ browser }) => {
    // 清这一场建的东西（并行隔离规矩）。放在 afterAll 而不是最后一条用例：串行的一组里前面红了后面不跑，
    // 收尾却一定要做。每一步记进注解，红的时候看得到停在哪一步。
    const note = (text: string): void => {
      test.info().annotations.push({ type: "cleanup", description: text });
    };
    if (work !== null) {
      await work.remove();
      work = null;
      note("临时工作区已删");
    }
    const baseURL = test.info().project.use.baseURL;
    if (baseURL === undefined) return;
    await cleanupTokensAs(browser, baseURL, ACCOUNTS.main, myTokens, note, async (request) => {
      if (projectId === "") return;
      const removed = await request.delete(`/api/v1/projects/${projectId}`);
      note(`删工程：${String(removed.status())}`);
    });
    await cleanupTokensAs(browser, baseURL, ACCOUNTS.other, otherTokens, note);
  });
});
