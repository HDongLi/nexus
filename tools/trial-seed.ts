// 首次启动灌一遍演示数据（T-0057，2026-11-30）：两个用户组、一个带部署声明的演示工程。
// 全部经接口做，用的就是页面的那几条路由：带 Origin 的登录请求拿 cookie，再以管理员身份建组、建工程。
// 工程里的文件用系统 git 推到它的裸仓（平台建仓时已经有 main 和一次初始提交），带提交者身份。
// 做法借自端到端的 servers-kit.ts 和 deploy-kit.ts，但不 import 端到端的文件：试用工具自成一体。
// 灌不成不挡启动：每一步各自报成败，调用方在窗口里说一句哪一步没成。同名的已经有了就不重建（幂等：
// 记录文件丢了再灌一次也不会多出一堆重名的）。
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { DEMO_DISPLAY_NAME, DEMO_GROUPS, DEMO_SLUG, demoFiles } from "./trial-demo.ts";

export interface SeedInput {
  /** 后端的地址，形如 http://127.0.0.1:4260。 */
  apiOrigin: string;
  username: string;
  password: string;
  /** 工程裸仓的根（PROJECTS_ROOT，不给就是 <数据目录>/projects）。 */
  projectsRoot: string;
}

export interface SeedGroup {
  id: string;
  name: string;
  memberIds: string[];
}

export interface SeedProject {
  id: string;
  slug: string;
  displayName: string;
}

interface Reply {
  status: number;
  body: Record<string, unknown>;
}

/** 带会话的最小接口客户端：写请求带 Origin（来源校验，规格 I-37），带 cookie。 */
function client(apiOrigin: string, cookie: string) {
  const call = async (method: string, path: string, body?: unknown): Promise<Reply> => {
    const response = await fetch(`${apiOrigin}${path}`, {
      method,
      headers: {
        Origin: apiOrigin,
        ...(cookie === "" ? {} : { Cookie: cookie }),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await response.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // 回的不是 JSON：状态码照样带回去。
    }
    return { status: response.status, body: parsed };
  };
  return { call };
}

const failureOf = (reply: Reply): string => {
  const error = reply.body.error as { message?: string; code?: string } | undefined;
  return `${String(reply.status)}${error ? ` ${error.code ?? ""} ${error.message ?? ""}` : ""}`;
};

/** 登录拿 cookie：Set-Cookie 里 nexus_session 那一段（值本身就是令牌，不进任何日志）。 */
async function signIn(
  apiOrigin: string,
  username: string,
  password: string,
): Promise<{ cookie: string; userId: string }> {
  const response = await fetch(`${apiOrigin}/api/v1/auth/login`, {
    method: "POST",
    headers: { Origin: apiOrigin, "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status !== 200)
    throw new Error(`登录回了 ${String(response.status)}（用户名或口令不对）`);
  const set = response.headers.getSetCookie().find((line) => line.startsWith("nexus_session="));
  const token = set?.split(";")[0];
  if (token === undefined) throw new Error("登录的回应里没有会话 cookie");
  const body = (await response.json()) as { user: { id: string } };
  return { cookie: token, userId: body.user.id };
}

/** 推一层文件到工程的默认分支：克隆裸仓（文件协议，不起任何服务）、写文件、提交、推回 main。回新的提交号。 */
async function pushFiles(
  projectsRoot: string,
  projectId: string,
  files: Record<string, string>,
): Promise<string> {
  const bare = join(projectsRoot, `${projectId}.git`);
  const room = await mkdtemp(join(tmpdir(), "nexus-trial-seed-"));
  const work = join(room, "repo");
  // 和平台自己跑 git 一样（modules/projects/git.ts）：不读服务器用户的配置——系统配置关掉、全局配置指到一个空文件，
  // 身份显式给，不许停下来问。这样提交者的全局设置（比如签名）不会把一次演示提交拦下。
  const config = join(room, "gitconfig");
  await writeFile(config, "", "utf8");
  const git = (args: readonly string[]): Promise<string> =>
    new Promise((resolve, reject) => {
      execFile(
        "git",
        args,
        {
          cwd: work,
          encoding: "utf8",
          timeout: 60_000,
          windowsHide: true,
          env: {
            ...process.env,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: config,
            GIT_TERMINAL_PROMPT: "0",
            GIT_AUTHOR_NAME: "nexus-trial",
            GIT_AUTHOR_EMAIL: "nexus-trial@localhost",
            GIT_COMMITTER_NAME: "nexus-trial",
            GIT_COMMITTER_EMAIL: "nexus-trial@localhost",
          },
        },
        (error, stdout, stderr) => {
          if (error)
            reject(new Error(`git ${args.join(" ")}：${stderr || stdout || error.message}`));
          else resolve(stdout);
        },
      );
    });
  try {
    // 工作目录先建出来再克隆进去（克隆进一个空目录是允许的）。2026-11-30 首次实弹：目录还没建就起 git，
    // Node 报的是 `spawn git ENOENT`，看着像 git 没装，其实是 cwd 不存在——Windows 上它照样报 ENOENT。
    await mkdir(work, { recursive: true });
    await git(["clone", "-q", pathToFileURL(bare).href, "."]);
    for (const [name, content] of Object.entries(files)) {
      await mkdir(dirname(join(work, name)), { recursive: true });
      await writeFile(join(work, name), content, "utf8");
    }
    await git(["add", "-A"]);
    await git(["commit", "-q", "-m", "Add the demo site and its deploy declaration"]);
    await git(["push", "-q", "origin", "HEAD:main"]);
    return (await git(["rev-parse", "HEAD"])).trim();
  } finally {
    await rm(room, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** 一步的结局：成了带着这一步的产出，没成带着原因。 */
export interface SeedStep {
  name: string;
  ok: boolean;
  /** 成了写一句做了什么，没成写原因。 */
  detail: string;
}

/**
 * 灌演示数据。回每一步的结局和每一步的产出（没成的那一步是 undefined）；ok 是「每一步都成了」。
 * 每一步各自接住自己的失败：一步不成，后面不依赖它的照做。
 */
export async function seedDemo(
  input: SeedInput,
): Promise<{ ok: boolean; steps: SeedStep[]; project: SeedProject | undefined }> {
  const steps: SeedStep[] = [];
  const attempt = async <T>(
    name: string,
    body: () => Promise<{ detail: string; value: T }>,
  ): Promise<T | undefined> => {
    try {
      const { detail, value } = await body();
      steps.push({ name, ok: true, detail });
      return value;
    } catch (err) {
      steps.push({ name, ok: false, detail: err instanceof Error ? err.message : String(err) });
      return undefined;
    }
  };

  // 登录不成后面都要会话：只报这一步。
  const session = await attempt("用 admin 登录", async () => {
    const made = await signIn(input.apiOrigin, input.username, input.password);
    return { detail: "拿到了会话", value: made };
  });
  if (session === undefined) return { ok: false, steps, project: undefined };
  const api = client(input.apiOrigin, session.cookie);

  const listGroups = async (): Promise<SeedGroup[]> => {
    const reply = await api.call("GET", "/api/v1/groups");
    if (reply.status !== 200) throw new Error(`读用户组清单回了 ${failureOf(reply)}`);
    return (reply.body.groups as SeedGroup[]) ?? [];
  };
  const ensureGroup = async (
    name: string,
    memberIds: string[],
  ): Promise<{ detail: string; value: SeedGroup }> => {
    const found = (await listGroups()).find((group) => group.name === name);
    if (found !== undefined) return { detail: "已经有了", value: found };
    const made = await api.call("POST", "/api/v1/groups", { name, memberIds });
    if (made.status !== 201) throw new Error(`建用户组「${name}」回了 ${failureOf(made)}`);
    return { detail: "建好了", value: made.body.group as SeedGroup };
  };
  await attempt(`建用户组「${DEMO_GROUPS.platform}」（管理员在组里）`, () =>
    ensureGroup(DEMO_GROUPS.platform, [session.userId]),
  );
  const projectGroup = await attempt(`建用户组「${DEMO_GROUPS.project}」`, () =>
    ensureGroup(DEMO_GROUPS.project, []),
  );

  const project = await attempt(`建演示工程「${DEMO_DISPLAY_NAME}」`, async () => {
    const listed = await api.call("GET", "/api/v1/projects");
    if (listed.status !== 200) throw new Error(`读工程清单回了 ${failureOf(listed)}`);
    const found = ((listed.body.projects as SeedProject[]) ?? []).find(
      (item) => item.slug === DEMO_SLUG,
    );
    if (found !== undefined)
      return { detail: "已经有了", value: { project: found, created: false } };
    const made = await api.call("POST", "/api/v1/projects", {
      slug: DEMO_SLUG,
      displayName: DEMO_DISPLAY_NAME,
    });
    if (made.status !== 201) throw new Error(`建工程回了 ${failureOf(made)}`);
    return {
      detail: "建好了",
      value: { project: made.body.project as SeedProject, created: true },
    };
  });

  if (project !== undefined) {
    const made = project;
    await attempt("把演示页面和部署声明推进演示工程的仓库", async () => {
      if (!made.created) return { detail: "仓库没动（工程是已有的）", value: undefined };
      const commit = await pushFiles(input.projectsRoot, made.project.id, demoFiles());
      return { detail: `推上了 ${commit.slice(0, 7)}`, value: undefined };
    });
    if (projectGroup !== undefined) {
      const group = projectGroup;
      await attempt(`让「${DEMO_GROUPS.project}」看得见演示工程`, async () => {
        const set = await api.call("PUT", `/api/v1/groups/${group.id}/projects`, {
          projectIds: [made.project.id],
        });
        if (set.status !== 200) throw new Error(`回了 ${failureOf(set)}`);
        return { detail: "好了", value: undefined };
      });
    }
  }
  return { ok: steps.every((step) => step.ok), steps, project: project?.project };
}
