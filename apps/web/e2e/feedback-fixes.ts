// The walks that can tell the review's fixes apart (review-11b-feedback-page.md, 2026-12-03): D-01 the two confirm
// buttons each own their sentence, D-02 a failed name list says so and the refresh fetches it again, D-03 a finished
// action repaints the row from the response before the list comes back. Registered inside feedback.spec.ts's serial
// group by reviewFixes(); they live here only because of the 400-line ceiling, the same reason as deploy-endings.ts.
// Each one also runs on its own (-g): ensureTwo builds the author, the project and the second item when no earlier
// test did, so that breaking the fix on purpose can be seen in a short run.
import { expect, test, type Route } from "@playwright/test";
import {
  LIST_ROUTE,
  TWO,
  acceptButton,
  ensureTwo,
  feedbackUrl,
  findItem,
  openRow,
  readOne,
  rejectButton,
  replyFeedback,
  rowHead,
  rowOf,
  shot,
  statusBadge,
} from "./feedback-kit.ts";
import { signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

const ACCEPT_SENTENCE = "会在工程 意见演示工程 的队列里入一条任务";
const REJECT_SENTENCE = "提交人会看到理由，不能收回";
const USERS_ROUTE = /\/api\/v1\/users(\?.*)?$/;
const PROJECTS_ROUTE = /\/api\/v1\/projects(\?.*)?$/;

export function reviewFixes(): void {
  test("清单拉取失败如实说，不显示成「还没有」；窄窗口下能用（768 像素以下）", async ({
    page,
    browser,
  }, testInfo) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await ensureTwo(page, browser, testInfo);
    await page.route(LIST_ROUTE, (route) => route.abort());
    await page.goto(feedbackUrl());
    await expect(page.getByText("意见清单拉取失败")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(/意见池是空的/)).toHaveCount(0);
    await expect(page.getByText(/没有符合筛选的意见/)).toHaveCount(0);
    await page.unroute(LIST_ROUTE);
    await page.getByRole("button", { name: "刷新" }).click();
    await expect(rowOf(page, TWO)).toBeVisible({ timeout: 15_000 });

    // 768 像素以下先等侧栏抽屉异步滑出窗口左边再量行内时间与横向溢出（与 my-feedback.spec.ts 对齐，消除过渡竞态）。
    await page.setViewportSize({ width: 430, height: 860 });
    await expect
      .poll(async () => (await page.locator("aside").first().boundingBox())?.x ?? 0, {
        timeout: 10_000,
      })
      .toBeLessThanOrEqual(-240);
    const head = rowHead(page, TWO);
    const narrowTime = head.locator("time").filter({ visible: true });
    await expect(narrowTime).toHaveCount(1);
    const timeBox = await narrowTime.boundingBox();
    const headBox = await head.boundingBox();
    expect(timeBox).not.toBeNull();
    expect(headBox).not.toBeNull();
    expect((timeBox?.x ?? 0) + (timeBox?.width ?? 0)).toBeLessThanOrEqual(
      (headBox?.x ?? 0) + (headBox?.width ?? 0),
    );
    const row = await openRow(page, TWO);
    for (const name of ["接受进队列", "驳回", "追问", "记备注"])
      await expect(row.getByRole("button", { name, exact: true })).toBeVisible();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
    await shot(page, "f07-narrow");
    await page.setViewportSize({ width: 1280, height: 720 });
    clean();
  });

  test("接受被检查件拦下（422，演的）：原因常显在这一条底下，命中的类型和次数列在旁边，说明留在框里，意见不变", async ({
    page,
  }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    const two = await findItem(page, TWO);
    expect(two).toBeDefined();
    const acceptRoute = new RegExp(`/api/v1/feedback/${two?.id ?? ""}/accept$`);
    await page.route(acceptRoute, (route) =>
      route.fulfill({
        status: 422,
        contentType: "application/json",
        body: JSON.stringify({
          error: {
            code: "feedback_text_blocked",
            message: "安检拦下了这段任务说明：疑似向外传凭据",
            requestId: "e2e-fb-422",
            details: {
              hits: [
                { type: "github-token", count: 2 },
                { type: "jwt", count: 1 },
              ],
            },
          },
        }),
      }),
    );
    await page.goto(feedbackUrl());
    const row = await openRow(page, TWO);
    const blockedText = "意见走查二：这段说明里带着像凭据的东西";
    await row.getByLabel("任务说明").fill(blockedText);
    await acceptButton(row).click();
    await row.getByRole("button", { name: "再点一次接受" }).click();
    await expect(row.getByText("任务说明被拦下了")).toBeVisible({ timeout: 15_000 });
    await expect(row.getByText(/命中：.*github-token × 2、jwt × 1/)).toBeVisible();
    await expect(row.getByText(/没有入队，哪里都没有留下/)).toBeVisible();
    await expect(row.getByLabel("任务说明")).toHaveValue(blockedText);
    await expect(statusBadge(row, "待分拣")).toBeVisible();
    await expect(acceptButton(row)).toBeEnabled();
    await page.waitForTimeout(1_200);
    await expect(row.getByText("任务说明被拦下了")).toBeVisible();
    await shot(page, "f08-blocked-422");
    await page.unroute(acceptRoute);
    expect((await readOne(page, two?.id ?? ""))?.status).toBe("pending");
    clean();
  });

  test("两颗两步确认各管各的那一句：先点的到点不收后点的句子；收起再展开不留悬空的句子（审查 D-01）", async ({
    page,
    browser,
  }, testInfo) => {
    // 两段 8 秒的复原、加上第三幕提交人回话要等满限频的 60 秒（单跑时从建那条意见起算），缺省的 30 秒不够。
    test.setTimeout(150_000);
    const clean = watchForMistakes(page);
    await signIn(page);
    await ensureTwo(page, browser, testInfo);
    await page.goto(feedbackUrl());
    const row = await openRow(page, TWO);

    // 第一幕（审查的探针 P1）：先点接受、隔 3 秒再点驳回——两颗都在确认态，两句后果都在行下。
    // 从前两句共用一个槽：接受那句被驳回的盖掉，接受的 8 秒到点时把驳回那句也收了，红色的确认钮底下空着。
    await acceptButton(row).click();
    await expect(row.getByText(ACCEPT_SENTENCE)).toBeVisible();
    await page.waitForTimeout(3_000);
    await row.getByLabel("驳回理由").fill("两颗都点了第一下，看哪一句先收掉");
    await rejectButton(row).click();
    await expect(row.getByText(REJECT_SENTENCE)).toBeVisible();
    await expect(row.getByText(ACCEPT_SENTENCE)).toBeVisible();
    // 接受的 8 秒先到：它那一颗复原、它那一句收掉；驳回那一颗还在确认态、那句还在。
    await expect(acceptButton(row)).toBeVisible({ timeout: 15_000 });
    await expect(row.getByText(ACCEPT_SENTENCE)).toHaveCount(0);
    await expect(row.getByRole("button", { name: "再点一次驳回" })).toBeVisible();
    await expect(row.getByText(REJECT_SENTENCE)).toBeVisible();
    // 驳回的 8 秒也到了：它那一颗复原、那句收掉。两下都没点第二下，服务器那头仍是待分拣。
    await expect(rejectButton(row)).toBeVisible({ timeout: 15_000 });
    await expect(row.getByText(REJECT_SENTENCE)).toHaveCount(0);
    await expect(statusBadge(row, "待分拣")).toBeVisible();
    expect((await findItem(page, TWO))?.status).toBe("pending");

    // 第二幕（探针 P2）：点了接受的第一下就把这一行收起、再展开。ConfirmButton 卸载不调 onReset，
    // 从前那一句会留在行下、而按钮已经是「接受进队列」。现在动作区卸载时把它收掉。
    await acceptButton(row).click();
    await expect(row.getByText(ACCEPT_SENTENCE)).toBeVisible();
    await rowHead(page, TWO).click();
    await expect(rowHead(page, TWO)).toHaveAttribute("aria-expanded", "false");
    await rowHead(page, TWO).click();
    await expect(acceptButton(row)).toBeVisible({ timeout: 15_000 });
    await expect(row.getByText(ACCEPT_SENTENCE)).toHaveCount(0);

    // 第三幕（同一条路的另一个口子）：点了接受的第一下，别人把这条意见追问了（这里经接口）——刷新后它成了追问中，
    // 接受那一颗跟着卸载，那一句同样要收掉。之后提交人回一句话把它带回待分拣，留给后面的用例。
    const two = await findItem(page, TWO);
    await acceptButton(row).click();
    await expect(row.getByText(ACCEPT_SENTENCE)).toBeVisible();
    const asked = await page.request.post(`/api/v1/feedback/${two?.id ?? ""}/question`, {
      data: { text: "别的管理员先追问了一句" },
    });
    expect(asked.status()).toBe(200);
    await page.getByRole("button", { name: "刷新" }).click();
    await expect(statusBadge(row, "追问中")).toBeVisible({ timeout: 15_000 });
    await expect(row.getByLabel("任务说明")).toHaveCount(0);
    await expect(row.getByText(ACCEPT_SENTENCE)).toHaveCount(0);
    // 重开回待分拣（规格 FB-14）；离这条意见上一次写满 60 秒才发（限频）。
    await replyFeedback(two?.id ?? "", "补一句，让它回到待分拣");
    await page.getByRole("button", { name: "刷新" }).click();
    await expect(statusBadge(row, "待分拣")).toBeVisible({ timeout: 15_000 });

    // 第四幕（复核 R-01）：点了接受的第一下，改主意先记一笔内部备注。备注落定后意见仍是待分拣，接受那颗还在确认态，
    // 它那句也该还在——从前 runAction 对任何动作都把这一条的几句收掉，记一条备注就把别颗的那句收了（钮红着、句子没了）。
    // 8 秒到点那颗照常自己复原，那句跟着收。
    await acceptButton(row).click();
    await expect(row.getByText(ACCEPT_SENTENCE)).toBeVisible();
    await row.getByLabel("内部备注", { exact: true }).fill("先记一笔：这类问题上周也有人报过");
    await row.getByRole("button", { name: "记备注", exact: true }).click();
    await expect(row.getByText("先记一笔：这类问题上周也有人报过")).toBeVisible({
      timeout: 15_000,
    });
    await expect(statusBadge(row, "待分拣")).toBeVisible();
    await expect(row.getByRole("button", { name: "再点一次接受" })).toBeVisible();
    await expect(row.getByText(ACCEPT_SENTENCE)).toBeVisible();
    await expect(acceptButton(row)).toBeVisible({ timeout: 15_000 });
    await expect(row.getByText(ACCEPT_SENTENCE)).toHaveCount(0);
    clean();
  });

  test("工程名、提交人名取失败：清单上方两张卡说原因，点「刷新」一并重取（审查 D-02）", async ({
    page,
    browser,
  }, testInfo) => {
    // 单跑时要先建提交人、工程和那条意见；满载的机器上给足余量，别出时序假红。
    test.setTimeout(90_000);
    const clean = watchForMistakes(page);
    await signIn(page);
    await ensureTwo(page, browser, testInfo);
    // 工程清单、账号清单进页面只取一次：拦掉它们，行里只剩「取不到」，从前页面上没有一张说原因的卡。
    await page.route(USERS_ROUTE, (route) => route.abort());
    await page.route(PROJECTS_ROUTE, (route) => route.abort());
    await page.goto(feedbackUrl());
    await expect(page.getByText("工程清单拉取失败")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("账号清单拉取失败")).toBeVisible();
    const row = rowOf(page, TWO);
    await expect(row).toContainText("（提交人名取不到）");
    await expect(row).toContainText("（工程名取不到）");
    await shot(page, "f09-names-failed");
    // 解除拦截后点「刷新」：两条重取，卡收掉，行里是名字（从前刷新不管这两条，只能重新进页面）。
    await page.unroute(USERS_ROUTE);
    await page.unroute(PROJECTS_ROUTE);
    await page.getByRole("button", { name: "刷新" }).click();
    await expect(page.getByText("工程清单拉取失败")).toHaveCount(0, { timeout: 15_000 });
    await expect(page.getByText("账号清单拉取失败")).toHaveCount(0);
    await expect(row).toContainText("意见演示工程");
    await expect(row).toContainText("e2e_fb_author");
    clean();
  });

  test("做完一个动作，下一轮清单还没回来时那一行已经是响应里的样子（规格 FB-42；审查 D-03）", async ({
    page,
    browser,
  }, testInfo) => {
    // 同上：单跑时要先建现场，满载的机器上给足余量。
    test.setTimeout(90_000);
    const clean = watchForMistakes(page);
    await signIn(page);
    await ensureTwo(page, browser, testInfo);
    await page.goto(feedbackUrl());
    const row = await openRow(page, TWO);
    // 把清单那一个请求扣住不让它回来（动作之后页面会作废清单再取一次）：此刻能把这一行更新成新状态的
    // 只有「用响应里那条重画」这一条路。审查改坏过：去掉它，八条走查照样绿——重取一百毫秒上下就到了，盖住了那一步。
    const held: Route[] = [];
    await page.route(LIST_ROUTE, (route) => {
      held.push(route);
    });
    await row.getByLabel("要提交人补充的问题").fill("这一下只看响应重画，不等清单");
    await row.getByRole("button", { name: "追问", exact: true }).click();
    await expect(statusBadge(row, "追问中")).toBeVisible({ timeout: 15_000 });
    await expect(row.getByText("在等提交人回话；回了话会回到待分拣")).toBeVisible();
    // 清单那次重取确实被扣着（有人来过、没放行），过一会儿行还是新的样子——不是重取画上去的。
    await expect.poll(() => held.length).toBeGreaterThan(0);
    await page.waitForTimeout(1_500);
    await expect(statusBadge(row, "追问中")).toBeVisible();
    // 放行：之后的轮询和重取照常。
    for (const route of held) await route.continue();
    await page.unroute(LIST_ROUTE);
    expect((await findItem(page, TWO))?.status).toBe("questioned");
    clean();
  });
}
