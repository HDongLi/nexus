// The servers page the way people use it (design 06a「端到端」, the part of spec RL-69 that belongs to
// server registration; 2026-11-30 T-0050): an administrator registers a server with a connection
// profile and sees "not verified yet"; verifying the connection turns its badge green; a server whose
// key the platform cannot use shows the reason inside its card; once a group claims a server, a
// member of that group sees it and an account in no group does not, and neither has administrator
// buttons or sends an administrator request; editing sends only what changed, and a cleared profile
// reads "not configured"; when the second step of a registration fails the dialog stays open and a
// second save sends only that step; removing takes two clicks, and the first one cancels itself.
// The connection attempts are answered by the in-repo fake executor (playwright.config.ts): the
// host name decides the outcome, so `badkey.example.com` is "the key is rejected".
//
// 2026-11-30, one departure from the design's wording: design 06a step 4 has the colleague who was
// put INTO the claiming group not see the claimed server. Spec RL-15 says the opposite (a member of
// the group that claimed a server does see it) and the backend follows the spec, so this step checks
// both people: the group's member sees both servers, and an account that belongs to no group sees
// only the unclaimed one and gets 404 when it asks for the other by id (RL-05). Behaviour follows
// the spec.
import { expect, test } from "@playwright/test";
import { ACCOUNTS } from "./accounts.ts";
import {
  cardOf,
  expectFitsHorizontally,
  expectNoAdmin,
  fillServerForm,
  openServers,
  openServersAs,
  readServers,
  recordRequests,
  registerButton,
  registerServer,
  serverWrites,
  settledDialog,
} from "./servers-kit.ts";
import { shot } from "./shots.ts";
import { signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

// Spec files run in parallel against one backend, and a retry does not reset its data: the stamp
// keeps this run's names unique.
const suffix = Date.now().toString(36);
const demoName = `演示服务器 ${suffix}`;
const badKeyName = `坏钥匙 ${suffix}`;
const groupName = `服务器演示组${suffix}`;
const memberName = `e2e_srv_member_${suffix}`;
const memberPassword = "member-password-1";
const retryName = `接力服务器 ${suffix}`;

test.describe.serial("服务器页", () => {
  test("管理员登记一台带连接档案的服务器：卡出现、还没验证过；重名挨着名字那一栏说", async ({
    page,
  }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await openServers(page);
    // 侧栏「开发」组里有入口：这一页人人能开。
    await expect(page.getByRole("link", { name: "服务器", exact: true })).toBeVisible();
    await shot(page, "01-servers-before");

    await registerServer(page, {
      name: demoName,
      baseUrl: "https://app.example.com",
      note: "演示用",
      user: "deploy",
      host: "10.0.0.1",
      port: "22",
    });
    const card = cardOf(page, demoName);
    await expect(card).toBeVisible();
    // 登记不连那台机器（规格 RL-10）：徽章是灰的「还没验证过」。
    const badge = card.getByText("还没验证过", { exact: true });
    await expect(badge).toBeVisible();
    await expect(badge).toHaveClass(/text-ink-2/);
    // 「打开生产面」有入口地址才有：新标签页，地址就是入口地址，不带任何票。
    const entry = card.getByRole("link", { name: "打开生产面" });
    await expect(entry).toHaveAttribute("href", "https://app.example.com");
    await expect(entry).toHaveAttribute("target", "_blank");
    await expect(entry).toHaveAttribute("rel", /noopener/);
    await expect(entry).toHaveAttribute("rel", /noreferrer/);

    // 重名（不分大小写由服务器把关，规格 RL-11）：那句话挪到名字那一栏挨着说，对话框不关。
    await page.getByRole("button", { name: "登记服务器" }).first().click();
    const dialog = page.getByRole("dialog", { name: "登记服务器" });
    await dialog.getByLabel("名字", { exact: true }).fill(demoName);
    await dialog.getByRole("button", { name: "登记", exact: true }).click();
    await expect(dialog.getByText("服务器名字已被占用")).toBeVisible({ timeout: 15_000 });
    await settledDialog(dialog);
    await shot(page, "02-name-taken");
    await dialog.getByRole("button", { name: "取消" }).click();
    await expect(dialog).toBeHidden();
    await shot(page, "03-registered-unverified");
    clean();
  });

  test("点「验证连接」：卡内说连得上、带用了多少毫秒，徽章变绿", async ({ page }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await openServers(page);
    const card = cardOf(page, demoName);
    await card.getByRole("button", { name: "验证连接" }).click();
    // 结果常显在卡内，同时清单重取：徽章跟着变。
    const badge = card.getByText("连得上", { exact: true });
    await expect(badge).toBeVisible({ timeout: 15_000 });
    await expect(badge).toHaveClass(/text-success/);
    await expect(card.getByRole("status")).toContainText("毫秒");
    await shot(page, "04-verified-ok");
    // 服务器那头也记成了通。
    const row = (await readServers(page)).find((server) => server.name === demoName);
    expect(row?.reachability).toBe("ok");
    clean();
  });

  test("认不过钥匙的服务器：卡内常显的那句说得出「钥匙」，徽章是「连不上」", async ({ page }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await openServers(page);
    // 连接档案要么填全、要么都留空（规格 RL-13）：漏了端口，那句话挨着端口框常显，对话框不关、什么都不发。
    await registerButton(page).click();
    const dialog = page.getByRole("dialog", { name: "登记服务器" });
    await fillServerForm(dialog, { name: badKeyName, user: "deploy", host: "badkey.example.com" });
    await dialog.getByRole("button", { name: "登记", exact: true }).click();
    await expect(dialog.getByRole("alert")).toContainText("填全");
    await expect(dialog.getByLabel("端口", { exact: true })).toHaveAttribute(
      "aria-invalid",
      "true",
    );
    await settledDialog(dialog);
    await shot(page, "05-profile-incomplete");
    await dialog.getByLabel("端口", { exact: true }).fill("22");
    await dialog.getByRole("button", { name: "登记", exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });
    const card = cardOf(page, badKeyName);
    await expect(card.getByText("还没验证过", { exact: true })).toBeVisible();
    await card.getByRole("button", { name: "验证连接" }).click();
    // 从没连得上过：徽章只有前半句（设计 06a「页面」）。
    const badge = card.getByText("连不上", { exact: true });
    await expect(badge).toBeVisible({ timeout: 15_000 });
    await expect(badge).toHaveClass(/text-destructive/);
    // 原因是平台写的一句人话：说得出是钥匙的事（规格 RL-20），不是 ssh 的原话。
    await expect(card.getByRole("alert")).toContainText("钥匙");
    await shot(page, "06-verified-bad-key");
    clean();
  });

  test("编辑：表单预填这一台和它的连接设置；改了的才发；清掉档案之后徽章说「没配置」", async ({
    page,
  }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await openServers(page);
    const sent = recordRequests(page);
    const card = cardOf(page, badKeyName);
    await card.getByRole("button", { name: "编辑" }).click();
    const dialog = page.getByRole("dialog", { name: "编辑服务器" });
    await expect(dialog).toBeVisible();
    // 预填：四样是服务器现在的值，连接的两样是这台现在的设置（卡里取过一次，对话框不再取）。
    await expect(dialog.getByLabel("名字", { exact: true })).toHaveValue(badKeyName);
    await expect(dialog.getByLabel("用户", { exact: true })).toHaveValue("deploy");
    await expect(dialog.getByLabel("主机", { exact: true })).toHaveValue("badkey.example.com");
    await expect(dialog.getByLabel("端口", { exact: true })).toHaveValue("22");
    await settledDialog(dialog);
    await shot(page, "07-edit-dialog");
    const note = "钥匙不对，先不连了";
    await dialog.getByLabel("备注", { exact: true }).fill(note);
    for (const label of ["用户", "主机", "端口"])
      await dialog.getByLabel(label, { exact: true }).fill("");
    await dialog.getByRole("button", { name: "保存", exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });
    // 改备注是一次 PATCH，只带备注那一样（规格 RL-17：没带的键保持原值）；清掉档案是一次整体替换的 PUT。
    expect(serverWrites(sent).map(({ method, body }) => [method, body])).toEqual([
      ["PATCH", { note }],
      ["PUT", { connection: null, appRoot: "" }],
    ]);
    await expect(card).toContainText(note);
    // 档案清掉了，服务器把验活复位成 unknown、没配档案的不再探（规格 RL-21）；管理员的卡里取了设置，说得出「没配置」。
    const badge = card.getByText("没配置", { exact: true });
    await expect(badge).toBeVisible({ timeout: 15_000 });
    await expect(badge).toHaveClass(/text-ink-2/);
    await shot(page, "07b-edited-unconfigured");
    // 再打开、什么都不改就保存：四样没变不发 PATCH，设置照旧整体替换一次。
    sent.length = 0;
    await card.getByRole("button", { name: "编辑" }).click();
    await expect(dialog.getByLabel("备注", { exact: true })).toHaveValue(note);
    await expect(dialog.getByLabel("用户", { exact: true })).toHaveValue("");
    await dialog.getByRole("button", { name: "保存", exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });
    expect(serverWrites(sent).map(({ method }) => method)).toEqual(["PUT"]);
    clean();
  });

  test("用户组认领之后：组里的同事看得见这台、不在任何组的同事看不见；两个人都没有管理的按钮，也不发管理的请求", async ({
    page,
    browser,
  }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    // 造一个同事（真接口），待会儿拉进组。
    const madeMember = await page.request.post("/api/v1/users", {
      data: { username: memberName, password: memberPassword },
    });
    expect(madeMember.status()).toBe(201);
    const demoId = (await readServers(page)).find((server) => server.name === demoName)?.id;
    if (demoId === undefined) throw new Error(`清单里没有「${demoName}」`);

    // 用户组页：建组、拉那个同事进去、把「演示服务器」认领给这个组——和「可见的工程」同一套加选清单。
    await page.goto("/groups");
    await expect(page.getByRole("heading", { level: 1, name: "用户组" })).toBeVisible({
      timeout: 15_000,
    });
    await page.getByRole("button", { name: "新建用户组" }).first().click();
    const create = page.getByRole("dialog", { name: "新建用户组" });
    await create.getByLabel("组名", { exact: true }).fill(groupName);
    await create.getByRole("button", { name: "创建" }).click();
    await expect(create).toBeHidden({ timeout: 15_000 });
    const groupRow = page
      .getByRole("list", { name: "用户组清单" })
      .locator("li")
      .filter({ hasText: groupName });
    await groupRow.click();
    await expect(page.getByRole("heading", { level: 1, name: groupName })).toBeVisible({
      timeout: 15_000,
    });
    // 组详情页刚建好的样子：两块可见性面板挨着（下面那张是滚到「可见的服务器」之后的）。
    await shot(page, "08a-group-detail-top");
    const addable = page
      .getByRole("list", { name: "可添加的同事清单" })
      .locator("li")
      .filter({ hasText: memberName });
    await addable.getByRole("button", { name: "加入" }).click();
    await expect(
      page.getByRole("list", { name: "组成员清单" }).locator("li").filter({ hasText: memberName }),
    ).toBeVisible({ timeout: 15_000 });
    const serverPick = page
      .getByRole("list", { name: "服务器加选清单" })
      .locator("li")
      .filter({ hasText: demoName });
    await serverPick.getByRole("button", { name: "加入" }).click();
    await expect(serverPick.getByRole("button", { name: "移出" })).toBeVisible({ timeout: 15_000 });
    await expect(serverPick).toContainText("组内可见");
    await shot(page, "08-group-claims-server");
    clean();

    const base = new URL(page.url()).origin;
    // 组里的那个同事：两台都看得见——「演示服务器」是他所在的组认领的，「坏钥匙」没被认领、人人看得见（规格 RL-15）。
    const member = await openServersAs(browser, base, {
      username: memberName,
      password: memberPassword,
    });
    await expectNoAdmin(member.page, member.sent);
    await expect(cardOf(member.page, demoName)).toBeVisible();
    await expect(cardOf(member.page, badKeyName)).toBeVisible();
    expect((await member.page.request.get(`/api/v1/servers/${demoId}`)).status()).toBe(200);
    await shot(member.page, "09-member-of-the-group-sees-both");
    await member.close();
    // 不在任何组的账号：「坏钥匙」看得见，「演示服务器」看不见；直接按编号读是 404，和不存在一样（规格 RL-05）。
    const outsider = await openServersAs(browser, base, ACCOUNTS.other);
    await expectNoAdmin(outsider.page, outsider.sent);
    await expect(cardOf(outsider.page, badKeyName)).toBeVisible();
    await expect(cardOf(outsider.page, demoName)).toHaveCount(0);
    expect((await outsider.page.request.get(`/api/v1/servers/${demoId}`)).status()).toBe(404);
    await shot(outsider.page, "09b-outsider-sees-one");
    await outsider.close();

    // 管理员的清单里两台都在。
    await openServers(page);
    await expect(cardOf(page, demoName)).toBeVisible();
    await expect(cardOf(page, badKeyName)).toBeVisible();
    await shot(page, "10-admin-sees-both");
    clean();
  });

  test("登记成了、连接设置没存上：对话框不关、说清存上了什么；再点保存只重发设置，不重复登记", async ({
    page,
  }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await openServers(page);
    const sent = recordRequests(page);
    // 在浏览器里把那次 PUT 设置拦成 500——只是测试里演的，应用不知道（规格里没有「让第二步失败」的口子）。
    // 登记和设置是页面分两步发的，第二步真的会失败：网络、权限、服务器重启。
    const settingsRoute = "**/api/v1/servers/*/settings";
    await page.route(settingsRoute, async (route) => {
      if (route.request().method() !== "PUT") return route.continue();
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({
          error: { code: "internal_error", message: "服务器内部错误", requestId: "e2e-forced" },
        }),
      });
    });
    await registerButton(page).click();
    const dialog = page.getByRole("dialog", { name: "登记服务器" });
    await fillServerForm(dialog, {
      name: retryName,
      user: "deploy",
      host: "10.0.0.2",
      port: "2222",
    });
    await dialog.getByRole("button", { name: "登记", exact: true }).click();
    // 那句话常显在对话框里，带上请求号；说的是「服务器已登记」——第一步已经落了库，不能让人再登记一遍。
    const failure = dialog.getByRole("alert");
    await expect(failure).toContainText("服务器已登记，连接设置没存上", { timeout: 15_000 });
    await expect(failure).toContainText("不会重复登记");
    await expect(failure).toContainText("e2e-forced");
    // 卡已经出现在清单里；四样锁住、按钮的字换成「保存」：这个对话框现在只是在补连接设置。
    await expect(cardOf(page, retryName)).toBeVisible();
    await expect(dialog.getByLabel("名字", { exact: true })).toBeDisabled();
    await expect(dialog.getByRole("button", { name: "登记", exact: true })).toHaveCount(0);
    await settledDialog(dialog);
    await shot(page, "11-registered-settings-failed");
    // 放行之后再点保存：只有设置那一步重发，内容和上一次一样。
    await page.unroute(settingsRoute);
    await dialog.getByRole("button", { name: "保存", exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });
    const writes = serverWrites(sent);
    expect(writes.map(({ method }) => method)).toEqual(["POST", "PUT", "PUT"]);
    const settings = { connection: { user: "deploy", host: "10.0.0.2", port: 2222 }, appRoot: "" };
    expect(writes[1]?.body).toEqual(settings);
    expect(writes[2]?.body).toEqual(settings);
    // 设置存上了：验证连接走的是存上的档案。
    const card = cardOf(page, retryName);
    await card.getByRole("button", { name: "验证连接" }).click();
    await expect(card.getByText("连得上", { exact: true })).toBeVisible({ timeout: 15_000 });
    await shot(page, "11b-settings-saved-on-retry");
    clean();
  });

  test("移除要点两下：第一下变成确认、卡还在；不点第二下自己复原；第二下卡才消失", async ({
    page,
  }) => {
    // 这一条里等复原的那一段从 3 秒成了 8 秒（2026-12-01）：窄屏、对话框、两次两步确认加起来离缺省的 30 秒太近。
    test.setTimeout(60_000);
    const clean = watchForMistakes(page);
    await signIn(page);
    await openServers(page);
    // 768 像素以下也要能用（AGENTS.md「界面怎么写」）：430 像素宽，页面不横向溢出，卡上的动作行折得下，
    // 编辑对话框放得进窗口、里面的输入框也不出框。
    await page.setViewportSize({ width: 430, height: 860 });
    // 侧栏收进抽屉有一段过渡（媒体查询的监听是异步的）：等它整个滑出窗口左边再量，别量在半路（同队列用例）。
    await expect
      .poll(async () => (await page.locator("aside").first().boundingBox())?.x ?? 0, {
        timeout: 10_000,
      })
      .toBeLessThanOrEqual(-240);
    await expectFitsHorizontally(page);
    const demoCard = cardOf(page, demoName);
    await expect(demoCard.getByRole("button", { name: "验证连接" })).toBeVisible();
    await expect(demoCard.getByRole("button", { name: "移除", exact: true })).toBeVisible();
    await shot(page, "11c-servers-narrow");
    await demoCard.getByRole("button", { name: "编辑" }).click();
    const narrowDialog = page.getByRole("dialog", { name: "编辑服务器" });
    await settledDialog(narrowDialog);
    const box = await narrowDialog.boundingBox();
    expect(box).not.toBeNull();
    expect(box?.x ?? -1).toBeGreaterThanOrEqual(0);
    expect((box?.x ?? 0) + (box?.width ?? 999)).toBeLessThanOrEqual(430);
    await expect(narrowDialog.getByLabel("端口", { exact: true })).toBeVisible();
    await shot(page, "11d-edit-dialog-narrow");
    await narrowDialog.getByRole("button", { name: "取消" }).click();
    await expect(narrowDialog).toBeHidden();
    await page.setViewportSize({ width: 1280, height: 720 });

    const card = cardOf(page, badKeyName);
    const remove = card.getByRole("button", { name: "移除", exact: true });
    await remove.click();
    const armed = card.getByRole("button", { name: "再点一次确认" });
    await expect(armed).toBeVisible();
    // 后果在第一下之后就说出来（规格 RL-67）：悬停可见，读屏软件会念。
    await expect(armed).toHaveAttribute("title", /用户组的认领关系/);
    // 第一下不生效：卡还在。
    await expect(card).toBeVisible();
    await shot(page, "12-remove-armed");
    // 8 秒内没有第二下（规格 A-72 勘误，2026-12-01：原 3 秒）：按钮自己复原，卡还在。
    await expect(remove).toBeVisible({ timeout: 15_000 });
    await expect(card).toBeVisible();
    await shot(page, "12b-remove-reset");

    await remove.click();
    await armed.click();
    await expect(card).toHaveCount(0, { timeout: 15_000 });
    // 别的卡不受影响。
    await expect(cardOf(page, demoName)).toBeVisible();
    await shot(page, "13-removed");
    clean();
  });
});
