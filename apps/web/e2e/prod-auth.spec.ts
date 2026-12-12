// 生产面认证前端走查（规格 PA-26、PA-27，设计 P1，2026-12-07 W2-P1-FE）：
// 登录页 OIDC 单点按钮显隐与错误态、侧栏账号菜单联动登出、人员页 SSO 徽章与两步确认安全并号，以及 430px 窄屏检查。
import { expect, test, type Page, type Route } from "@playwright/test";
import { ACCOUNTS } from "./accounts.ts";
import { fillLoginForm, signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

const HOME = /^https?:\/\/[^/]+\/apps$/;
const AT = "2026-12-06T08:00:00.000Z";
const ID = {
  admin: "10000000-0000-4000-8000-000000000001",
  alice: "10000000-0000-4000-8000-000000000002",
  aliceJit: "10000000-0000-4000-8000-000000000003",
  bob: "10000000-0000-4000-8000-000000000004",
  ops: "10000000-0000-4000-8000-000000000005",
} as const;

const userButton = (page: Page) =>
  page.getByRole("button", { name: new RegExp(ACCOUNTS.main.username) });
const rowOf = (page: Page, username: string) =>
  page
    .getByRole("list", { name: "人员清单" })
    .locator("li")
    .filter({ has: page.locator("span.font-mono", { hasText: new RegExp(`^${username}$`) }) });
const fulfillJson = (route: Route, status: number, body: unknown) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

async function expectFitsHorizontally(page: Page): Promise<void> {
  const fits = await page.evaluate(() => {
    const scroller = document.querySelector("div.overflow-y-auto");
    return {
      window: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      content: scroller === null || scroller.scrollWidth <= scroller.clientWidth,
    };
  });
  expect(fits.window, "整页不该横向滚动").toBe(true);
  expect(fits.content, "内容区不该横向滚动").toBe(true);
}

const makeAccount = (id: string, username: string, displayName: string, isAdmin = false) => ({
  id,
  username,
  displayName,
  isAdmin,
  isDisabled: false,
  createdAt: AT,
  passwordChangedAt: AT,
});

const makeLink = (
  id: string,
  userId: string,
  username: string,
  displayName: string,
  opts: { hasPassword: boolean; isAdmin: boolean; issuer: string; subject: string },
) => ({ id, userId, username, displayName, ...opts, lastLoginAt: AT });

function makePeopleFixture() {
  return {
    accounts: [
      makeAccount(ID.admin, "admin", "系统管理员", true),
      makeAccount(ID.alice, "alice", "张敏"),
      makeAccount(ID.aliceJit, "alice-2", "张敏"),
      makeAccount(ID.bob, "bob", "王强"),
      makeAccount(ID.ops, "ops-sso", "值班运维", true),
    ],
    links: [
      makeLink("20000000-0000-4000-8000-000000000001", ID.aliceJit, "alice-2", "张敏", {
        hasPassword: false,
        isAdmin: false,
        issuer: "https://idp-a.example.test",
        subject: "sub-alice-001",
      }),
      makeLink("20000000-0000-4000-8000-000000000002", ID.bob, "bob", "王强", {
        hasPassword: true,
        isAdmin: false,
        issuer: "https://idp-a.example.test",
        subject: "sub-bob-001",
      }),
      makeLink("20000000-0000-4000-8000-000000000003", ID.ops, "ops-sso", "值班运维", {
        hasPassword: false,
        isAdmin: true,
        issuer: "https://idp-b.example.test",
        subject: "sub-ops-001",
      }),
    ],
  };
}

test("登录页：未启用 OIDC 时不出现企业按钮，口令登录正常（真接口）", async ({ page }) => {
  const clean = watchForMistakes(page);
  const statusRes = page.waitForResponse((res) => res.url().includes("/api/v1/auth/oidc/status"));
  await page.goto("/login");
  const status = await statusRes;
  expect(status.status()).toBe(200);
  expect(await status.json()).toMatchObject({ enabled: false });

  await expect(page.getByRole("heading", { level: 1, name: "登录到 nexus" })).toBeVisible();
  await expect(page.getByRole("button", { name: /^使用 .+ 登录$/ })).toHaveCount(0);

  await fillLoginForm(page, ACCOUNTS.main);
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).toHaveURL(HOME, { timeout: 15_000 });
  clean();
});

test("登录页：启用 OIDC 展示次级按钮并带安全 next 跳转；状态探测失败静默降级", async ({ page }) => {
  const clean = watchForMistakes(page);
  let statusMode: "enabled" | "failed" = "enabled";
  await page.route("**/api/v1/auth/oidc/status", (route) =>
    statusMode === "failed"
      ? fulfillJson(route, 500, {
          error: { code: "internal_error", message: "boom", requestId: "req-oidc-500" },
        })
      : fulfillJson(route, 200, { enabled: true, providerName: "企业统一认证", faceMode: "prod" }),
  );

  const visitedSignin: string[] = [];
  await page.route("**/api/v1/auth/oidc/signin*", (route) => {
    const u = new URL(route.request().url());
    visitedSignin.push(`${u.pathname}${u.search}`);
    return route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: "<html><body><h1>IdP 授权页</h1></body></html>",
    });
  });

  await page.goto("/login?next=%2Fpeople");
  const ssoButton = page.getByRole("button", { name: "使用 企业统一认证 登录" });
  await expect(ssoButton).toBeVisible({ timeout: 15_000 });
  await ssoButton.click();
  await expect(page.getByRole("heading", { name: "IdP 授权页" })).toBeVisible();
  expect(visitedSignin[0]).toBe("/api/v1/auth/oidc/signin?next=%2Fpeople");

  // 非法外域 next 回落站内首页 /。
  await page.goto(`/login?next=${encodeURIComponent("https://evil.example/steal")}`);
  await expect(ssoButton).toBeVisible({ timeout: 15_000 });
  await ssoButton.click();
  await expect(page.getByRole("heading", { name: "IdP 授权页" })).toBeVisible();
  expect(visitedSignin[1]).toBe("/api/v1/auth/oidc/signin?next=%2F");

  // 探测失败静默降级：不弹错、不画按钮、不阻断口令登录。
  statusMode = "failed";
  await page.goto("/login");
  await expect(page.getByRole("heading", { level: 1, name: "登录到 nexus" })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^使用 .+ 登录$/ })).toHaveCount(0);
  await fillLoginForm(page, ACCOUNTS.main);
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).toHaveURL(HOME, { timeout: 15_000 });
  clean();
});

test("登录页：oidc_error 封闭枚举常显中文提示，未知码忽略，重提登录时清掉提示", async ({
  page,
}) => {
  const clean = watchForMistakes(page);

  await page.goto("/login?oidc_error=account_disabled");
  await expect(page.getByRole("alert")).toContainText("该账号已停用，请联系管理员");

  await page.goto("/login?oidc_error=invalid_state");
  await expect(page.getByRole("alert")).toContainText("登录状态已过期，请重新点击登录");

  // 未知错误码不入封闭枚举：不回显原文、不渲染错误条。
  await page.goto("/login?oidc_error=upstream_secret_stack");
  await expect(page.getByRole("heading", { level: 1, name: "登录到 nexus" })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.getByText("upstream_secret_stack")).toHaveCount(0);

  // 重新提交登录（模拟 401）：清掉旧 OIDC 提示，只剩本次提交的口令错误。
  await page.goto("/login?oidc_error=account_disabled");
  await expect(page.getByRole("alert")).toContainText("该账号已停用");
  await page.route("**/api/v1/auth/login", (route) =>
    fulfillJson(route, 401, {
      error: { code: "auth_invalid_credentials", message: "bad", requestId: "req-login-401" },
    }),
  );
  await fillLoginForm(page, { username: ACCOUNTS.main.username, password: "wrong-password" });
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveCount(1);
  await expect(page.getByRole("alert")).toContainText("用户名或口令不对");
  await expect(page.getByRole("alert")).not.toContainText("该账号已停用");
  clean();
});

test("账号菜单退出：口令会话调 oidc/logout 回登录页，OIDC 会话有 endSessionUrl 时整页跳转", async ({
  page,
}) => {
  const clean = watchForMistakes(page);
  await signIn(page);

  const logoutRes = page.waitForResponse(
    (res) => res.url().endsWith("/api/v1/auth/oidc/logout") && res.request().method() === "POST",
  );
  await userButton(page).click();
  await page.getByRole("menuitem", { name: "退出登录" }).click();
  const res = await logoutRes;
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({ ok: true, endSessionUrl: null });
  await expect(page).toHaveURL(/\/login$/, { timeout: 15_000 });

  // OIDC 会话退出：返回非空 endSessionUrl 时整页跳转到 IdP 注销地址。
  await signIn(page);
  const idpLogoutUrl = "https://idp.example.test/connect/logout";
  await page.route("**/api/v1/auth/oidc/logout", async (route) => {
    await route.fetch();
    await fulfillJson(route, 200, { ok: true, endSessionUrl: idpLogoutUrl });
  });
  await page.route(idpLogoutUrl, (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: "<html><body><h1>身份中心已注销</h1></body></html>",
    }),
  );

  await userButton(page).click();
  await page.getByRole("menuitem", { name: "退出登录" }).click();
  await expect(page).toHaveURL(idpLogoutUrl, { timeout: 15_000 });
  await expect(page.getByRole("heading", { name: "身份中心已注销" })).toBeVisible();
  clean();
});

test("人员页：SSO 徽章、纯 JIT 并号、目标过滤、两步确认与 8 秒复原、409 常显及并号刷新", async ({
  page,
}) => {
  const clean = watchForMistakes(page);
  await signIn(page);

  const fixture = makePeopleFixture();
  const absorbPayloads: { sourceUserId: string; targetUserId: string }[] = [];
  let failNextAbsorb = true;

  await page.route("**/api/v1/users", (route) =>
    fulfillJson(route, 200, { accounts: fixture.accounts }),
  );
  await page.route("**/api/v1/identity/oidc-links", (route) =>
    fulfillJson(route, 200, { links: fixture.links }),
  );
  await page.route("**/api/v1/identity/sso-absorb", (route) => {
    const body = route.request().postDataJSON() as { sourceUserId: string; targetUserId: string };
    absorbPayloads.push(body);
    if (failNextAbsorb) {
      failNextAbsorb = false;
      return fulfillJson(route, 409, {
        error: {
          code: "oidc_target_already_linked",
          message: "target already linked",
          requestId: "req-absorb-409",
        },
      });
    }
    fixture.accounts = fixture.accounts.filter((a) => a.id !== body.sourceUserId);
    const target = fixture.accounts.find((a) => a.id === body.targetUserId);
    fixture.links = fixture.links.map((link) =>
      link.userId === body.sourceUserId && target !== undefined
        ? {
            ...link,
            userId: target.id,
            username: target.username,
            displayName: target.displayName,
            hasPassword: true,
          }
        : link,
    );
    return fulfillJson(route, 200, {
      ok: true,
      targetUserId: body.targetUserId,
      movedGroupsCount: 2,
    });
  });

  await page.goto("/people");
  const jitRow = rowOf(page, "alice-2");
  const aliceRow = rowOf(page, "alice");
  const bobRow = rowOf(page, "bob");
  const opsRow = rowOf(page, "ops-sso");
  const adminRow = rowOf(page, "admin");
  await expect(jitRow).toBeVisible({ timeout: 15_000 });

  for (const row of [jitRow, bobRow, opsRow])
    await expect(row.getByText("SSO", { exact: true })).toBeVisible();
  for (const row of [aliceRow, adminRow])
    await expect(row.getByText("SSO", { exact: true })).toHaveCount(0);

  await expect(jitRow.getByRole("button", { name: "并入已有账号" })).toBeVisible();
  for (const row of [aliceRow, bobRow, opsRow, adminRow]) {
    await expect(row.getByRole("button", { name: "并入已有账号" })).toHaveCount(0);
  }

  // 展开行内并号面板，核验目标下拉排除自身与同 issuer 已绑定账号（bob）。
  await jitRow.getByRole("button", { name: "并入已有账号" }).click();
  const select = jitRow.getByLabel("目标账号");
  const options = await select.locator("option").allTextContents();
  expect(options.some((t) => t.includes("（alice）"))).toBe(true);
  expect(options.some((t) => t.includes("（ops-sso）"))).toBe(true);
  expect(options.some((t) => t.includes("（alice-2）"))).toBe(false);
  expect(options.some((t) => t.includes("（bob）"))).toBe(false);
  await select.selectOption(ID.alice);

  // 两步确认：首击切为确认态并常显后果，不发请求；8 秒未确认自动复原。
  const absorbButton = jitRow.getByRole("button", { name: "并入目标账号", exact: true });
  const confirmButton = jitRow.getByRole("button", { name: /再点一次确认并入/ });
  const consequence = jitRow.getByText(
    "将把该 SSO 身份与所属用户组并入目标账号，原 JIT 账号会被删除",
  );
  await absorbButton.click();
  await expect(confirmButton).toBeVisible();
  await expect(consequence).toBeVisible();
  expect(absorbPayloads).toHaveLength(0);
  await expect(absorbButton).toBeVisible({ timeout: 15_000 });
  await expect(consequence).toHaveCount(0);

  // 409 错误行内 Notice 常显（无原生弹窗）。
  await absorbButton.click();
  await confirmButton.click();
  await expect(jitRow.getByRole("alert")).toContainText("目标账号已绑定同来源 SSO");
  await expect(jitRow).toBeVisible();

  // 再次两步确认并号成功：源 JIT 行消失，目标账号 alice 获得 SSO 徽章。
  await absorbButton.click();
  await confirmButton.click();
  await expect(rowOf(page, "alice-2")).toHaveCount(0, { timeout: 15_000 });
  await expect(aliceRow.getByText("SSO", { exact: true })).toBeVisible();
  await expect(page.getByText("已完成账号并入")).toBeVisible();
  expect(absorbPayloads.at(-1)).toEqual({ sourceUserId: ID.aliceJit, targetUserId: ID.alice });
  clean();
});

test("430px 窄屏无横向溢出，且非管理员访问 /people 不请求 oidc-links", async ({ page }) => {
  await page.setViewportSize({ width: 430, height: 860 });
  const clean = watchForMistakes(page);

  await page.route("**/api/v1/auth/oidc/status", (route) =>
    fulfillJson(route, 200, { enabled: true, providerName: "企业统一认证", faceMode: "prod" }),
  );
  await page.goto("/login?oidc_error=account_disabled");
  await expect(page.getByRole("button", { name: "使用 企业统一认证 登录" })).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.getByRole("alert")).toContainText("该账号已停用");
  await expectFitsHorizontally(page);

  const asked: string[] = [];
  page.on("request", (req) => asked.push(req.url()));
  await signIn(page, ACCOUNTS.other);
  await page.goto("/people");
  await expect(page.getByText("需要管理员")).toBeVisible({ timeout: 15_000 });
  expect(asked.filter((u) => /\/api\/v1\/(users|identity\/oidc-links)/.test(u))).toEqual([]);

  await page.context().clearCookies();
  await signIn(page, ACCOUNTS.main);
  const fixture = makePeopleFixture();
  await page.route("**/api/v1/users", (route) =>
    fulfillJson(route, 200, { accounts: fixture.accounts }),
  );
  await page.route("**/api/v1/identity/oidc-links", (route) =>
    fulfillJson(route, 200, { links: fixture.links }),
  );
  await page.goto("/people");
  const jitRow = rowOf(page, "alice-2");
  await expect(jitRow).toBeVisible({ timeout: 15_000 });
  await jitRow.getByRole("button", { name: "并入已有账号" }).click();
  await expect(jitRow.getByLabel("目标账号")).toBeVisible();
  await expectFitsHorizontally(page);
  clean();
});
