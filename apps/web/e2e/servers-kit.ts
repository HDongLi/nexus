// Helpers for the servers spec (2026-11-30, T-0050, sixth slice): the locators, registering a server
// the way a person does (the page's own dialog), and a read through the page's own origin. They
// live in their own file for the same reason as queue-kit.ts (the 400-line ceiling on the spec);
// nothing here decides anything.
import { expect, type Browser, type Locator, type Page } from "@playwright/test";
import type { Credentials } from "./accounts.ts";
import { signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

export const list = (page: Page): Locator => page.getByRole("list", { name: "服务器清单" });

/**
 * A server's card, found by its name. The name has to match a whole element: a note or a verify
 * result that happens to contain the same characters is not the card's name.
 */
export function cardOf(page: Page, name: string): Locator {
  return list(page)
    .locator("li")
    .filter({ has: page.getByText(name, { exact: true }) });
}

/** The header's「登记服务器」. An empty list offers a second one in its place-holder; take the first. */
export const registerButton = (page: Page): Locator =>
  page.getByRole("button", { name: "登记服务器" }).first();

/** One request the page sent: method and address, and for a write the body it sent. */
export interface Sent {
  method: string;
  url: string;
  body: unknown;
}

/**
 * From now on, record every request this page sends. What a non-administrator's page sent, and
 * which steps a save sent (one or two, and what was in them), are both asserted from this log.
 */
export function recordRequests(page: Page): Sent[] {
  const sent: Sent[] = [];
  page.on("request", (request) => {
    let body: unknown;
    if (request.method() !== "GET") {
      try {
        body = request.postDataJSON();
      } catch {
        body = request.postData();
      }
    }
    sent.push({ method: request.method(), url: request.url(), body });
  });
  return sent;
}

/** Every write this page sent to the servers API, in order (list and settings reads are not in it). */
export const serverWrites = (sent: readonly Sent[]): Sent[] =>
  sent.filter(({ method, url }) => url.includes("/api/v1/servers") && method !== "GET");

/**
 * The requests only an administrator's page may send (spec RL-06): the settings and verify routes,
 * and every write. A non-administrator's page must have sent none of them.
 */
export const adminRequests = (sent: readonly Sent[]): Sent[] =>
  sent.filter(
    ({ method, url }) =>
      url.includes("/api/v1/servers") && (method !== "GET" || /\/(settings|verify)/.test(url)),
  );

export interface ServerForm {
  name: string;
  baseUrl?: string;
  avatar?: string;
  note?: string;
  user?: string;
  host?: string;
  port?: string;
  appRoot?: string;
}

/** Fills the fields that are given; the others are left as the dialog opened with. */
export async function fillServerForm(dialog: Locator, form: ServerForm): Promise<void> {
  const text = async (label: string, value: string | undefined): Promise<void> => {
    if (value !== undefined) await dialog.getByLabel(label, { exact: true }).fill(value);
  };
  await text("名字", form.name);
  await text("入口地址", form.baseUrl);
  await text("头像字", form.avatar);
  await text("备注", form.note);
  await text("用户", form.user);
  await text("主机", form.host);
  await text("端口", form.port);
  await text("应用根目录", form.appRoot);
}

/** Register a server the way an administrator does: the button, the dialog, 「登记」, wait for it to close. */
export async function registerServer(page: Page, form: ServerForm): Promise<void> {
  await registerButton(page).click();
  const dialog = page.getByRole("dialog", { name: "登记服务器" });
  await expect(dialog).toBeVisible();
  await fillServerForm(dialog, form);
  await dialog.getByRole("button", { name: "登记", exact: true }).click();
  await expect(dialog).toBeHidden({ timeout: 15_000 });
}

/**
 * Wait for a dialog's pop-in animation to finish before a screenshot is taken: the floating face
 * fades in over 150 ms (ui-kit styles.css), and a shot taken inside that window shows the page
 * through it. The dialog's computed opacity is 1 only once the animation is over.
 */
export const settledDialog = (dialog: Locator): Promise<void> =>
  expect(dialog).toHaveCSS("opacity", "1");

/** Open the servers page and wait for its heading (the first load compiles the page and is the slowest). */
export async function openServers(page: Page): Promise<void> {
  await page.goto("/servers");
  await expect(page.getByRole("heading", { level: 1, name: "服务器" })).toBeVisible({
    timeout: 15_000,
  });
}

export interface ServerRow {
  id: string;
  name: string;
  reachability: string;
}

/** Ask the API for the server list: the same origin the page itself reads through. */
export async function readServers(page: Page): Promise<ServerRow[]> {
  const response = await page.request.get("/api/v1/servers");
  expect(response.status()).toBe(200);
  return ((await response.json()) as { servers: ServerRow[] }).servers;
}

/**
 * Another account opens the servers page: its own browser context (so the administrator's session is
 * not pushed out), recording every request it sends from the sign-in on. Hand back `close`, which
 * first checks the page for script errors and native dialogs, then closes the context.
 */
export async function openServersAs(browser: Browser, base: string, account: Credentials) {
  const context = await browser.newContext({ baseURL: base });
  const page = await context.newPage();
  const cleanWatch = watchForMistakes(page);
  const sent = recordRequests(page);
  await signIn(page, account);
  await openServers(page);
  return {
    page,
    sent,
    close: async (): Promise<void> => {
      cleanWatch();
      await context.close();
    },
  };
}

/** 卡上只有管理员才有的按钮和开关（规格 RL-65）：一个都不许出现在非管理员的卡里。 */
const ADMIN_CONTROLS: readonly string[] = [
  "编辑",
  "验证连接",
  "移除",
  "加工程进这台",
  "停用",
  "恢复",
  "再点一次确认移除",
  "自动发布",
];

/**
 * A non-administrator's servers page (spec RL-65, RL-06, AP-12): it opens read-only while console
 * `mainNav` hides management links (`minRole: "projectAdmin"`, 2026-12-12 T-0132), and there is no
 * administrator control — no「登记服务器」in the header, not one administrator button or switch inside
 * a card — and not one administrator request was sent.
 * 2026-11-30 (T-0053): the second wave gives every binding row a「发布」(and「回退」) button that anyone
 * who can see the project may use (spec RL-34). The administrator requests check is unchanged.
 */
export async function expectNoAdmin(page: Page, sent: readonly Sent[]): Promise<void> {
  const adminRes = await page.request.get("/api/v1/projects/administered");
  const isProjectAdmin =
    adminRes.status() === 200 &&
    (((await adminRes.json()) as { projectIds?: string[] }).projectIds?.length ?? 0) > 0;
  await expect(page.getByRole("link", { name: "服务器", exact: true })).toHaveCount(
    isProjectAdmin ? 1 : 0,
  );
  await expect(page.getByRole("link", { name: "设置", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "登记服务器" })).toHaveCount(0);
  const cards = page.getByRole("list", { name: "服务器清单" });
  for (const name of ADMIN_CONTROLS)
    await expect(cards.getByRole("button", { name, exact: true })).toHaveCount(0);
  await expect(cards.getByRole("switch")).toHaveCount(0);
  expect(adminRequests(sent)).toEqual([]);
}

/**
 * Nothing sticks out sideways at this viewport (AGENTS.md: every page is usable below 768 pixels):
 * neither the window nor the area the page scrolls in.
 */
export async function expectFitsHorizontally(page: Page): Promise<void> {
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
