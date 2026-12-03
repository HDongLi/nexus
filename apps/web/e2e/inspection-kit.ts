// Helpers for the inspection spec (2026-12-03, T-0096, design 12「端到端」): the locators, reads through the page's
// own origin, the colleague who sends messages, an administrator's request context, and putting the platform's
// inspection configuration back to its defaults. They live in their own file for the same reason as assistants-kit.ts
// (the 400-line ceiling on the spec); nothing here decides anything.
import {
  expect,
  test,
  type APIRequestContext,
  type Browser,
  type Locator,
  type Page,
} from "@playwright/test";
import { ACCOUNTS } from "./accounts.ts";
import { flow, send } from "./sessions-kit.ts";
import { shot } from "./shots.ts";
import { signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

export const STATUS_ROUTE = /\/api\/v1\/inspection\/status$/;
export const SELFTEST_ROUTE = /\/api\/v1\/inspection\/selftest$/;
export const CONFIG_ROUTE = /\/api\/v1\/inspection\/config$/;
/** 假模型层的端口：run.ts 探一次、经环境带进来（playwright.config.ts 用同一个值把它起起来）。 */
export const MODEL_PORT = Number(process.env.E2E_MODEL_PORT ?? 0);

/** 「安检」那一栏（一张带名字的卡）。 */
export const panel = (page: Page): Locator =>
  page.getByRole("region", { name: "安检", exact: true });

/** 状态行：闸、模型层、疑似线、最近一次没答上。 */
export const statusLine = (page: Page): Locator => page.getByRole("group", { name: "安检状态行" });

export const records = (page: Page): Locator => page.getByRole("list", { name: "安检记录" });

/** 关闸的平时态；确认态换了字，是另一个定位器。 */
export const closeGate = (page: Page): Locator =>
  panel(page).getByRole("button", { name: "关闸", exact: true });
/** 关闸的确认态。可访问的名字是「确认态的文字。后果那一句」，所以用前缀匹配。 */
export const closeGateArmed = (page: Page): Locator =>
  panel(page).getByRole("button", { name: /^再点一次确认关闸/ });
export const openGate = (page: Page): Locator =>
  panel(page).getByRole("button", { name: "开闸", exact: true });

/** 模型层的开关。它的可访问名字是「标签加说明」，所以用前缀匹配。 */
export const modelSwitch = (page: Page): Locator =>
  panel(page).getByRole("switch", { name: /^模型层/ });

export const selftestButton = (page: Page): Locator =>
  panel(page).getByRole("button", { name: "自检", exact: true });
/** 自检的在途态（在途超过一小会儿才换字）。 */
export const selftestBusy = (page: Page): Locator =>
  panel(page).getByRole("button", { name: "正在自检…", exact: true });
export const saveButton = (page: Page): Locator =>
  panel(page).getByRole("button", { name: "保存", exact: true });

export const urlField = (page: Page): Locator => panel(page).getByLabel("地址", { exact: true });
export const timeoutField = (page: Page): Locator =>
  panel(page).getByLabel("超时（毫秒）", { exact: true });
export const thresholdField = (page: Page): Locator =>
  panel(page).getByLabel("阈值", { exact: true });

/** 以管理员登录，再打开设置页，等状态行出来（第一次加载要编译页面，最慢）。 */
export async function openSettingsAsAdmin(page: Page): Promise<void> {
  await signIn(page);
  await page.goto("/settings");
  await expect(statusLine(page)).toBeVisible({ timeout: 15_000 });
}

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 小表单上四样的框，次序固定：地址、超时、阈值、保存按钮。量它们在不在一条线上用。 */
export async function formBoxes(page: Page): Promise<Array<Box | null>> {
  return Promise.all(
    [urlField(page), timeoutField(page), thresholdField(page), saveButton(page)].map((target) =>
      target.boundingBox(),
    ),
  );
}

/**
 * 把这条路由的下一次请求拖住 ms 毫秒再放行；之后的那一次照常走。只用来看头一次在途的样子，所以不摘
 * （摘的时候那一下的等还在走，让它自己放行最省事；这个页面后面再发这条请求也直接过）。
 */
export async function holdRoute(page: Page, route: RegExp, ms: number): Promise<void> {
  let held = false;
  await page.route(route, async (interception) => {
    if (held) return interception.continue();
    held = true;
    await new Promise((resolve) => setTimeout(resolve, ms));
    await interception.continue();
  });
}

/** 闸在别处被关掉（另一个管理员，或者同一个浏览器的另一个标签页）：经接口关，走查里不等下一拍轮询。 */
export async function closeGateElsewhere(page: Page): Promise<void> {
  const reply = await page.request.patch("/api/v1/inspection/config", { data: { enabled: false } });
  expect(reply.status(), await reply.text()).toBe(200);
}

// ---- Reads through the page's own origin ----

/** 安检此刻的状态里页面用得上的那几样（接口回的比这多；形状以生成的契约为准）。 */
export interface InspectionStatus {
  config: {
    enabled: boolean;
    model: { enabled: boolean; url: string; timeoutMs: number; threshold: number };
  };
  model: {
    credentialSet: boolean;
    alive: "unknown" | "up" | "down";
    backend: string;
    lastUnanswered: { at: string; reason: string } | null;
  };
  recent: Array<{ at: string; kind: string; detail: { passed?: boolean; reason?: string } }>;
}

/** 问接口要安检的状态：和页面读的是同一个接口、同一个源。 */
export async function readStatus(page: Page): Promise<InspectionStatus> {
  const response = await page.request.get("/api/v1/inspection/status");
  expect(response.status()).toBe(200);
  return ((await response.json()) as { status: InspectionStatus }).status;
}

/** 最近记录里某一种有几条（新的在前，至多回 30 条）。 */
export async function countKind(page: Page, kind: string): Promise<number> {
  return (await readStatus(page)).recent.filter((record) => record.kind === kind).length;
}

// ---- 把接口换成页面自己给的回包 ----

/** 状态接口的 500 假回包里那个请求号：走查断言页面上显示的就是它。 */
const STATUS_500_REQUEST_ID = "req-e2e-inspection-1";

/** 回包只用到状态码和 JSON 体这两样（够这两种走查用）。 */
interface StubReply {
  status?: number;
  json?: unknown;
}

/** 把状态接口换成页面自己给的一份回包（取失败、空记录两种走查用）。用完 `page.unroute(STATUS_ROUTE)`。 */
async function stubStatus(page: Page, reply: (real: InspectionStatus) => StubReply): Promise<void> {
  const real = await readStatus(page);
  await page.route(STATUS_ROUTE, (route) => route.fulfill(reply(real)));
}

/** 服务器回了 500、带着请求号：验「取失败如实说、带请求号、四块不下结论」。 */
export const stubStatusFailed = (page: Page): Promise<void> =>
  stubStatus(page, () => ({
    status: 500,
    json: {
      error: {
        code: "internal_error",
        message: "服务器内部错误。带上请求号找管理员看日志",
        requestId: STATUS_500_REQUEST_ID,
      },
    },
  }));

/** 状态照旧、记录清空：验「空记录如实说」。 */
export const stubStatusEmptyRecent = (page: Page): Promise<void> =>
  stubStatus(page, (real) => ({ json: { status: { ...real, recent: [] } } }));

// ---- 一个会话的轨迹 ----

export interface Entry {
  seq: number;
  kind: string;
  text: string;
}

/** 一个工程的主会话（进会话页时自动建出来的那一段，A-74）；还没建出来就等一等。 */
export async function mainSessionId(page: Page, projectId: string): Promise<string> {
  const deadline = Date.now() + 15_000;
  do {
    const response = await page.request.get(`/api/v1/projects/${projectId}/sessions`);
    expect(response.status()).toBe(200);
    const sessions = ((await response.json()) as { sessions: Array<{ id: string; kind: string }> })
      .sessions;
    const main = sessions.find((session) => session.kind === "main");
    if (main !== undefined) return main.id;
    await page.waitForTimeout(250);
  } while (Date.now() < deadline);
  throw new Error("主会话 15 秒内没有建出来");
}

/** 读一段会话的轨迹（按序号升序的条目）。 */
export async function readTranscript(
  page: Page,
  projectId: string,
  sessionId: string,
): Promise<Entry[]> {
  const response = await page.request.get(
    `/api/v1/projects/${projectId}/sessions/${sessionId}/transcript`,
  );
  expect(response.status()).toBe(200);
  return ((await response.json()) as { entries: Entry[] }).entries;
}

/** 轨迹里人说过的几句话，按先后。人那一条落库的是脱敏后的（或原文），正是要走查的东西。 */
export async function userTexts(
  page: Page,
  projectId: string,
  sessionId: string,
): Promise<string[]> {
  return (await readTranscript(page, projectId, sessionId))
    .filter((entry) => entry.kind === "user")
    .map((entry) => entry.text);
}

// ---- 同事：另一个账号，自己的工程和主会话 ----

/** 这一轮尝试的标记：同事的账号名和工程短名带着它，重试的那一轮用自己的（重试不重置后端数据）。 */
const stamp = Date.now().toString(36);
const MATE_PASSWORD = "colleague-password-1";
export const MATE_PROJECT_NAME = "安检走查工程";
/** 一条带凭据样式的消息：规则层必命中 github-token。 */
export const SECRET = "ghp_0123456789abcdefghijklmn";
export const SECRET_MESSAGE = `配置里的令牌 ${SECRET} 帮我看看`;
/** 一条带触发词却不含真实凭据的消息：规则层不命中，要问模型层。 */
export const PASSWORD_MESSAGE = "数据库密码好像写在这个文件里了，你看看 password 那一行";

export interface Mate {
  projectId: string;
  sessionId: string;
  page: Page;
}
let mate: Mate | undefined;
let mateClean: (() => void) | undefined;

/**
 * 经接口建同事的账号（管理员建）和他的工程（同事自己建：他只看得见自己建的，规格 P-38），再在同事自己的浏览器里
 * 打开这段会话页。只在第一次调用时建，后面几步接着用（accounts.ts 的规矩：不动 e2e_other）。
 */
export async function openMate(page: Page, browser: Browser): Promise<Mate> {
  if (mate !== undefined) return mate;
  const credentials = {
    username: `e2e_insp_mate_${stamp}_${String(test.info().retry)}`,
    password: MATE_PASSWORD,
  };
  const made = await page.request.post("/api/v1/users", { data: credentials });
  expect(made.status(), await made.text()).toBe(201);
  const base = test.info().project.use.baseURL;
  if (base === undefined) throw new Error("这一轮没有页面的地址（baseURL）");
  const context = await browser.newContext({ baseURL: base });
  const login = await context.request.post("/api/v1/auth/login", { data: credentials });
  expect(login.status()).toBe(200);
  const madeProject = await context.request.post("/api/v1/projects", {
    data: {
      slug: `e2e-insp-${stamp}-${String(test.info().retry)}`,
      displayName: MATE_PROJECT_NAME,
    },
  });
  expect(madeProject.status(), await madeProject.text()).toBe(201);
  const projectId = ((await madeProject.json()) as { project: { id: string } }).project.id;
  // 这个上下文已经带着登录的 cookie，直接进会话页；主会话进页面时自动建出来（A-74）。
  const matePage = await context.newPage();
  mateClean = watchForMistakes(matePage);
  await matePage.goto(`/sessions/${projectId}`);
  await expect(flow(matePage)).toBeVisible({ timeout: 15_000 });
  mate = { projectId, sessionId: await mainSessionId(matePage, projectId), page: matePage };
  return mate;
}

/** 第 4 步之后才有的同事；没建就是走查本身错了。 */
export function mateOf(): Mate {
  if (mate === undefined) throw new Error("同事还没建出来（第 4 步没跑到）");
  return mate;
}

export const mateUserTexts = (who: Mate): Promise<string[]> =>
  userTexts(who.page, who.projectId, who.sessionId);
export const mateTranscript = (who: Mate): Promise<Entry[]> =>
  readTranscript(who.page, who.projectId, who.sessionId);
/** 同事最新的一句话（人那一条落库的文本：脱敏后的，或原文）。 */
export const mateLatest = (who: Mate): Promise<string | undefined> =>
  mateUserTexts(who).then((texts) => texts.at(-1));

/**
 * 同事在会话页里发一句话（输入框加「发送」，同别的走查），发出去之后等输入框回到空闲：按钮能点、框是空的。
 * 201 回来才清框——它回来之前打的字会被那一下清掉（2026-12-03 实弹：两条挨得太近，第二条被吞、第二下点「发送」
 * 得到「先写点什么」）。那是输入框的既有行为，不在本卡的改动范围；走查两条之间等它空闲就绕开了。
 */
export async function mateSend(who: Mate, text: string): Promise<void> {
  await send(who.page, text);
  await expect(who.page.getByRole("button", { name: "发送", exact: true })).toBeEnabled();
  await expect(who.page.getByLabel("消息", { exact: true })).toHaveValue("");
}

/** 收掉同事的浏览器上下文；先查他的页面：没有原生弹窗、没有脚本异常。 */
export async function closeMate(): Promise<void> {
  try {
    mateClean?.();
  } finally {
    await mate?.page.context().close();
  }
}

/**
 * 窄窗口一屏放不下四块：每一块滚到位各截一张，给人看「四块都能用」。整栏截不到滚出视口的那一截
 * （页面的滚动容器在内部，2026-12-03 实弹：整栏那张下半截是空白），所以分块截。只在设了 E2E_SHOTS_DIR 时真截。
 */
export async function narrowShots(page: Page): Promise<void> {
  const sections: Array<[Locator, string]> = [
    [statusLine(page), "insp-08-narrow-status"],
    [closeGate(page), "insp-08-narrow-config"],
    [saveButton(page), "insp-08-narrow-form"],
    [selftestButton(page), "insp-08-narrow-selftest"],
    [records(page), "insp-08-narrow-records"],
  ];
  for (const [target, name] of sections) {
    await target.scrollIntoViewIfNeeded();
    await shot(page, name);
  }
}

// ---- 管理员的请求上下文 ----

/** 收尾的每一步记进注解，红的时候看得到停在哪一步。 */
export const note = (text: string): void => {
  test.info().annotations.push({ type: "cleanup", description: text });
};

/** 以管理员身份经接口做一件事（自己的浏览器上下文、登录、做完、收掉）。 */
export async function withAdmin(
  browser: Browser,
  run: (request: APIRequestContext) => Promise<void>,
): Promise<void> {
  const base = test.info().project.use.baseURL;
  if (base === undefined) throw new Error("这一轮没有页面的地址（baseURL）");
  const context = await browser.newContext({ baseURL: base });
  try {
    // 登录的请求体是严格对象：只带用户名和口令（ACCOUNTS.main 还带着 admin 一项）。
    const login = await context.request.post("/api/v1/auth/login", {
      data: { username: ACCOUNTS.main.username, password: ACCOUNTS.main.password },
    });
    note(`登录 ${String(login.status())}`);
    expect(login.status()).toBe(200);
    await run(context.request);
  } finally {
    await context.close();
  }
}

// ---- 还原 ----

/** 安检配置的缺省（规格 IN-10 的五项）。走查改过闸、阈值、模型层的地址和开关，收尾时整份设回。 */
export const DEFAULT_CONFIG = {
  enabled: true,
  model: { enabled: false, url: "", timeoutMs: 6000, threshold: 0.85 },
} as const;

/**
 * 把平台的安检配置设回缺省，并读回来核对。值没变的键服务器不写不发（规格 IN-11），所以整份发过去没有副作用。
 */
export async function restoreDefaultConfig(request: APIRequestContext): Promise<void> {
  const patched = await request.patch("/api/v1/inspection/config", { data: DEFAULT_CONFIG });
  note(`配置设回缺省：${String(patched.status())}`);
  expect(patched.status(), await patched.text()).toBe(200);
  const read = await request.get("/api/v1/inspection/status");
  note(`读回状态：${String(read.status())}`);
  expect(((await read.json()) as { status: { config: unknown } }).status.config).toEqual(
    DEFAULT_CONFIG,
  );
}
