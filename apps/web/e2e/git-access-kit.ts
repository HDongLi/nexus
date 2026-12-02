// Helpers for the git-access spec (2026-12-03, T-0075, design 07「端到端」): the locators, creating and revoking a token
// the way a person does (the page's own form and list), a read through the page's own origin, and a real `git` client
// working in a temporary directory against the address the page shows. They live in their own file for the same reason
// as servers-kit.ts (the 400-line ceiling on the spec); nothing here decides anything.
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  expect,
  type APIRequestContext,
  type Browser,
  type Locator,
  type Page,
} from "@playwright/test";
import { type Credentials } from "./accounts.ts";
import { signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

// ---- 页面上的位置 ----

/** 侧栏底部的账号按钮：名字里有用户名。 */
export const accountButton = (page: Page, account: Credentials): Locator =>
  page.getByRole("button", { name: new RegExp(account.username) });

/** 工程详情页的「克隆」块。 */
export const clonePanel = (page: Page): Locator => page.getByRole("region", { name: "克隆" });
export const cloneAddress = (page: Page): Locator => clonePanel(page).locator("code");

export const tokenList = (page: Page): Locator => page.getByRole("list", { name: "访问令牌清单" });

/** 令牌的一行，按名字找。名字要整个元素相等：别处碰巧含同样几个字的不算。 */
export function rowOf(page: Page, name: string): Locator {
  return tokenList(page)
    .locator("li")
    .filter({ has: page.getByText(name, { exact: true }) });
}

/** 只显示一次的那张卡（建成后才有）。 */
export const newTokenCard = (page: Page): Locator =>
  page.getByRole("region", { name: "新建的访问令牌" });
export const nameInput = (page: Page): Locator => page.getByLabel("名字", { exact: true });
export const createButton = (page: Page): Locator =>
  page.getByRole("button", { name: "新建", exact: true });

export async function openProject(page: Page, projectId: string): Promise<void> {
  await page.goto(`/projects/${projectId}`);
  await expect(clonePanel(page)).toBeVisible({ timeout: 15_000 });
}

/** Open the access tokens page and wait for its heading (the first load compiles the page and is the slowest). */
export async function openAccessTokens(page: Page): Promise<void> {
  await page.goto("/access-tokens");
  await expect(page.getByRole("heading", { level: 1, name: "访问令牌" })).toBeVisible({
    timeout: 15_000,
  });
}

/** Sign in, then reach the page the way a person does: the account menu,「访问令牌」. */
export async function openAccessTokensViaMenu(page: Page, account: Credentials): Promise<void> {
  await signIn(page, account);
  await accountButton(page, account).click();
  await page.getByRole("menuitem", { name: "访问令牌" }).click();
  await page.waitForURL((url) => url.pathname === "/access-tokens");
  await expect(page.getByRole("heading", { level: 1, name: "访问令牌" })).toBeVisible();
}

/**
 * Replace the page's `navigator.clipboard.writeText` by a stub that remembers the value, and hand back a way to read
 * the last value. Design 07「端到端」: whether a real click writes the clipboard is not verified (unstable in a
 * headless browser); what is verified is that the button is there and that clicking it gives feedback. The stub
 * makes the feedback deterministic — the button only changes to「已复制」once the write resolved — and lets the
 * test check that the value handed to the clipboard is the right one.
 */
export async function stubClipboard(page: Page): Promise<() => Promise<string>> {
  await page.addInitScript(() => {
    const holder = window as unknown as { copiedText?: string };
    holder.copiedText = "";
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: (text: string) => {
          holder.copiedText = text;
          return Promise.resolve();
        },
      },
    });
  });
  return () => page.evaluate(() => (window as unknown as { copiedText?: string }).copiedText ?? "");
}

/** 原文的形状：`nexus_` 加 43 个 base64url 字符，共 49 个（设计 07「访问令牌的用例」）。 */
export const SECRET_SHAPE = /^nexus_[A-Za-z0-9_-]{43}$/;

/**
 * Create a token the way a person does: type the name, click「新建」, wait for the one-time card, and read the
 * secret off it. The secret lives in the test process's memory only: never written to a file, never logged.
 */
export async function createToken(page: Page, name: string): Promise<string> {
  await nameInput(page).fill(name);
  await createButton(page).click();
  const card = newTokenCard(page);
  await expect(card).toBeVisible({ timeout: 15_000 });
  const secret = (await card.locator("code").innerText()).trim();
  expect(secret).toMatch(SECRET_SHAPE);
  return secret;
}

/** Revoke a token the way a person does: the first click arms the button, the second takes effect. */
export async function revokeToken(page: Page, name: string): Promise<void> {
  const row = rowOf(page, name);
  await row.getByRole("button", { name: "吊销", exact: true }).click();
  await row.getByRole("button", { name: "再点一次确认" }).click();
  await expect(rowOf(page, name)).toHaveCount(0, { timeout: 15_000 });
}

export interface TokenRow {
  id: string;
  name: string;
  lastUsedAt: string | null;
}

/** Ask the API for the signed-in person's own tokens: the same origin the page itself reads through. */
export async function readTokens(page: Page): Promise<TokenRow[]> {
  const response = await page.request.get("/api/v1/access-tokens");
  expect(response.status()).toBe(200);
  return ((await response.json()) as { accessTokens: TokenRow[] }).accessTokens;
}

/** Basic 写法的头：用户名空着、口令是原文（规格 GA-05）。 */
function basicAuth(secret: string): string {
  return `Basic ${Buffer.from(`:${secret}`).toString("base64")}`;
}

/**
 * Ask one Git endpoint directly, with the token and nothing else, and hand back the status code. Used where the
 * walkthrough names a code (401 after revoking, 404 for an outsider): what `git` prints for those differs between
 * versions and platforms, the status does not.
 */
export async function gitStatusWith(page: Page, address: string, secret: string): Promise<number> {
  const response = await page.request.get(`${address}/info/refs?service=git-receive-pack`, {
    headers: { Authorization: basicAuth(secret) },
  });
  return response.status();
}

// ---- 真 git ----

/** 一次 git 的结果：退出码，和标准输出加标准错误合在一起的话。 */
export interface GitResult {
  code: number;
  output: string;
}

const GIT_TIMEOUT_MS = 60_000;

/**
 * Run a real `git`. The rules of design 07「端到端」: it never stops to ask (`GIT_TERMINAL_PROMPT=0`), it never
 * touches credentials stored on the machine (`credential.helper=`), author and committer are given on every
 * command. The machine's own git configuration is not read either (`GIT_CONFIG_NOSYSTEM`, and `GIT_CONFIG_GLOBAL`
 * pointing at an empty file): somebody's `insteadOf`, proxy or commit signing would make the result depend on the
 * machine. Same isolation as apps/api/src/testing/git-stage.ts.
 *
 * The token travels in the `Authorization` header (`http.extraHeader`, Basic with an empty username and the secret
 * as the password, spec GA-05). It goes in through `GIT_CONFIG_*` environment variables rather than `-c` on the
 * command line: a command line shows up in process listings and verbatim in every spawn error.
 * `GIT_CONFIG_VALUE_0` is the value alone — the key is already named by `GIT_CONFIG_KEY_0`. Writing the `-c` form
 * (`http.extraHeader=Authorization: …`) there makes git send a header literally called `http.extraHeader=Authorization`,
 * which the platform's HTTP parser refuses with a bare 400 (2026-12-03 实弹, caught by printing the raw request).
 */
export function runGit(
  cwd: string,
  options: { secret: string | undefined; emptyConfig: string },
  args: readonly string[],
): Promise<GitResult> {
  // 令牌那一项只在有令牌时给：GIT_CONFIG_COUNT 说有几项，git 只读这么多项。
  const token =
    options.secret === undefined
      ? {}
      : {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "http.extraHeader",
          GIT_CONFIG_VALUE_0: `Authorization: ${basicAuth(options.secret)}`,
        };
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: options.emptyConfig,
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    ...token,
  };
  const flags = [
    "-c",
    "credential.helper=",
    "-c",
    "core.autocrlf=false",
    "-c",
    "user.name=nexus-e2e",
    "-c",
    "user.email=e2e@nexus.local",
  ];
  return new Promise((resolve) => {
    execFile(
      "git",
      [...flags, ...args],
      {
        cwd,
        env,
        encoding: "utf8",
        windowsHide: true,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        // 不带 error.message：里面是命令行。两头的话合起来给人看断言（里面没有令牌：令牌不在命令行上）。
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : -1;
        resolve({ code, output: `${stdout}\n${stderr}`.trim() });
      },
    );
  });
}

/**
 * A real working copy in a temporary directory: cloned from the address the page shows, with a token; commits and
 * pushes happen inside it. Removed when done, whatever happened.
 */
export class GitWork {
  /** 临时目录（工作区和空的 gitconfig 都在它里面），用完整个删掉。 */
  readonly root: string;
  /** 工作区。 */
  readonly dir: string;
  readonly emptyConfig: string;

  private constructor(root: string) {
    this.root = root;
    this.dir = join(root, "work");
    this.emptyConfig = join(root, "empty.gitconfig");
  }

  /** 在一个新的临时目录里准备一个空的 gitconfig；工作区还没克隆。 */
  private static async fresh(): Promise<GitWork> {
    const work = new GitWork(await mkdtemp(join(tmpdir(), "nexus-e2e-git-")));
    await writeFile(work.emptyConfig, "", "utf8");
    return work;
  }

  private git(args: readonly string[], secret?: string): Promise<GitResult> {
    return runGit(this.dir, { secret, emptyConfig: this.emptyConfig }, args);
  }

  /** 成了才返回；没成抛错，带上 git 说的话。 */
  private async must(result: Promise<GitResult>, what: string): Promise<GitResult> {
    const outcome = await result;
    if (outcome.code !== 0)
      throw new Error(`git ${what} 没成（退出码 ${String(outcome.code)}）：\n${outcome.output}`);
    return outcome;
  }

  /** Clone the address the page shows, through the page's own origin, with the token. */
  static async clone(address: string, secret: string): Promise<GitWork> {
    const work = await GitWork.fresh();
    try {
      await work.must(
        runGit(work.root, { secret, emptyConfig: work.emptyConfig }, [
          "clone",
          "-q",
          address,
          "work",
        ]),
        "clone",
      );
      return work;
    } catch (error) {
      await work.remove();
      throw error;
    }
  }

  /**
   * Clone expecting it to be refused. Resolves with what git said; throws if the clone succeeded after all (the
   * working copy is removed either way, so nothing is left behind).
   */
  static async tryClone(address: string, secret: string): Promise<string> {
    const work = await GitWork.fresh();
    try {
      const outcome = await runGit(work.root, { secret, emptyConfig: work.emptyConfig }, [
        "clone",
        "-q",
        address,
        "work",
      ]);
      if (outcome.code === 0) throw new Error(`本该被拒的克隆成了：${address}`);
      return outcome.output;
    } finally {
      await work.remove();
    }
  }

  /** 当前分支名。 */
  async branch(): Promise<string> {
    return (
      await this.must(this.git(["rev-parse", "--abbrev-ref", "HEAD"]), "rev-parse")
    ).output.trim();
  }

  /** 提交数。 */
  async commitCount(): Promise<string> {
    return (await this.must(this.git(["rev-list", "--count", "HEAD"]), "rev-list")).output.trim();
  }

  /** Write a file and commit it; hands back the new commit's id. */
  async commit(message: string): Promise<string> {
    await writeFile(join(this.dir, `change-${Date.now()}.txt`), `${message}\n`, "utf8");
    await this.must(this.git(["add", "-A"]), "add");
    await this.must(this.git(["commit", "-q", "-m", message]), "commit");
    return (await this.must(this.git(["rev-parse", "HEAD"]), "rev-parse")).output.trim();
  }

  /** Push `main`. Resolves when it went through; throws with what git said otherwise. */
  async push(secret: string): Promise<void> {
    await this.must(this.git(["push", "-q", "origin", "main"], secret), "push");
  }

  /** Push expecting it to be refused. Resolves with what git said; throws if the push went through after all. */
  async pushExpectingRefusal(secret: string): Promise<string> {
    const outcome = await this.git(["push", "-q", "origin", "main"], secret);
    if (outcome.code === 0) throw new Error("本该被拒的推送成了");
    return outcome.output;
  }

  async remove(): Promise<void> {
    await rm(this.root, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Another account opens the tokens page in its own browser context (so the first account's session is not pushed
 * out), watching for script errors and native dialogs. `close` checks the page and closes the context; when the
 * check fails it still closes the context first, then throws.
 */
export async function openAccessTokensAs(browser: Browser, base: string, account: Credentials) {
  const context = await browser.newContext({ baseURL: base });
  const page = await context.newPage();
  const cleanWatch = watchForMistakes(page);
  await openAccessTokensViaMenu(page, account);
  return {
    page,
    close: async (): Promise<void> => {
      let mistake: unknown;
      try {
        cleanWatch();
      } catch (error) {
        mistake = error;
      }
      await context.close();
      if (mistake !== undefined) throw mistake;
    },
  };
}

/**
 * Sign in as one account in a context of its own, revoke the tokens this run created for it, do one more thing
 * only that account can do (delete the project it created), and close the context. Every step tolerates "already
 * gone"; when the sign-in fails there is nothing left to do but close. Each step is noted, so a red run shows
 * where the cleanup stopped.
 */
export async function cleanupTokensAs(
  browser: Browser,
  baseURL: string,
  account: Credentials,
  tokenIds: readonly string[],
  note: (text: string) => void,
  extra: (request: APIRequestContext) => Promise<void> = async () => undefined,
): Promise<void> {
  const context = await browser.newContext({ baseURL });
  try {
    // 登录的请求体是严格对象：只带用户名和口令（账号对象还带着 admin 一项）。
    const login = await context.request.post("/api/v1/auth/login", {
      data: { username: account.username, password: account.password },
    });
    note(`登录 ${account.username}：${String(login.status())}`);
    if (login.status() !== 200) return;
    for (const id of tokenIds) {
      if (id === "") continue;
      const revoked = await context.request.delete(`/api/v1/access-tokens/${id}`);
      note(`吊销令牌 ${id}：${String(revoked.status())}`);
    }
    await extra(context.request);
  } finally {
    await context.close();
  }
}
