import type { DatabaseHandle } from "@nexus/db";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  clearTokens,
  createToken,
  gitHttp,
  listenOnLoopback,
  type Token,
} from "./testing/git-stage.ts";
import { call, createTestDatabase, dumpWarnings, type TestApp } from "./testing/kit.ts";
import { clearGroups, PEOPLE, seedGroup } from "./testing/people.ts";
import {
  clearProjects,
  createdId,
  create,
  HEAVY,
  projectRoots,
  signIn,
  stage,
  type Roots,
  type Session,
  type Troupe,
} from "./testing/projects.ts";

/**
 * 谁能拉谁能推（规格 GA-12，2026-12-02）：看得见就能拉也能推，读和写不分开；看不见的克隆和推送都按不存在回。
 * 真的 git 对着真监听。组直接种进表（G-31 的办法），再由管理员经路由换成员。
 */

let database: DatabaseHandle;
let roots: Roots;

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
});

afterAll(async () => {
  await roots.removeAll();
  await database.close();
});

beforeEach(async () => {
  await clearProjects(database.db);
  await clearGroups(database.db);
  await clearTokens(database.db);
});

interface Cast {
  api: TestApp;
  troupe: Troupe;
  carol: Session;
  groupId: string;
  tokens: Record<"alice" | "bob" | "carol" | "chief", Token>;
  url(slug: string): string;
  close(): Promise<void>;
}

/** 甲、乙同组，丙不在；管理员 chief。四个账号各带一枚令牌。工程由甲建，建工程自动挂上甲的组（规格 G-34）。 */
async function cast(root: string, members: string[]): Promise<Cast> {
  const troupe = await stage(database.db, root);
  const group = await seedGroup(database.db, { name: "dev", memberIds: members });
  const carol = await signIn(database.db, troupe.api.app, "carol");
  const { api } = troupe;
  const tokens = {
    alice: await createToken(api.app, troupe.alice.cookie, "alice-git"),
    bob: await createToken(api.app, troupe.bob.cookie, "bob-git"),
    carol: await createToken(api.app, carol.cookie, "carol-git"),
    chief: await createToken(api.app, troupe.chief.cookie, "chief-git"),
  };
  const listener = await listenOnLoopback(api.app);
  return {
    api,
    troupe,
    carol,
    groupId: group.id,
    tokens,
    url: listener.gitUrl,
    close: () => listener.close(),
  };
}

const git = (args: string[], cwd: string, work: string) => gitHttp(args, cwd, { work });

describe("看得见就能拉也能推（规格 GA-12）", () => {
  it(
    "乙克隆、推 main 成功，甲拉到乙的提交；丙克隆和推送都 404；管理员克隆和推送成功；丙进组后成功；乙出组后推送 404",
    async () => {
      const root = await roots.fresh();
      const { api, troupe, carol, groupId, tokens, url, close } = await cast(root, []);
      const { alice, bob, chief } = troupe;
      try {
        // 组员先定甲、乙；丙不在
        const joined = await call(api.app, PEOPLE.members(groupId), {
          method: "PUT",
          cookie: chief.cookie,
          body: { userIds: [alice.user.id, bob.user.id] },
        });
        expect(joined.status, dumpWarnings(api)).toBe(200);
        createdId(await create(api.app, alice.cookie, { slug: "alpha" }));

        // 乙：克隆、提交、推 main
        const bobRepo = join(root, "bob");
        const run = (args: string[], cwd: string, token: Token) =>
          gitHttp(args, cwd, { secret: token.secret, work: root });
        const bobClone = await run(["clone", "-q", url("alpha"), bobRepo], root, tokens.bob);
        expect(bobClone.code, `${bobClone.stderr}\n${dumpWarnings(api)}`).toBe(0);
        await git(["commit", "-q", "--allow-empty", "-m", "from bob"], bobRepo, root);
        const bobPush = await run(["push", "-q", "origin", "main"], bobRepo, tokens.bob);
        expect(bobPush.code, `${bobPush.stderr}\n${dumpWarnings(api)}`).toBe(0);

        // 甲拉到乙的提交
        const aliceRepo = join(root, "alice");
        const aliceClone = await run(["clone", "-q", url("alpha"), aliceRepo], root, tokens.alice);
        expect(aliceClone.code, aliceClone.stderr).toBe(0);
        const subject = await git(["log", "-1", "--format=%s"], aliceRepo, root);
        expect(subject.stdout.trim()).toBe("from bob");

        // 丙：克隆 404；硬推（拿到地址）也 404
        const carolClone = await run(
          ["clone", "-q", url("alpha"), join(root, "carol")],
          root,
          tokens.carol,
        );
        expect(carolClone.code).not.toBe(0);
        expect(carolClone.stderr).toMatch(/not found|404/u);
        const carolRepo = join(root, "carol-seeded");
        await git(["init", "-q", "-b", "main", carolRepo], root, root);
        await git(["commit", "-q", "--allow-empty", "-m", "carol tries"], carolRepo, root);
        await git(["remote", "add", "origin", url("alpha")], carolRepo, root);
        const carolPush = await run(["push", "-q", "origin", "main"], carolRepo, tokens.carol);
        expect(carolPush.code).not.toBe(0);
        expect(carolPush.stderr).toMatch(/not found|404/u);

        // 管理员：克隆和推送成功
        const chiefRepo = join(root, "chief");
        const chiefClone = await run(["clone", "-q", url("alpha"), chiefRepo], root, tokens.chief);
        expect(chiefClone.code, chiefClone.stderr).toBe(0);
        await git(["commit", "-q", "--allow-empty", "-m", "from chief"], chiefRepo, root);
        const chiefPush = await run(["push", "-q", "origin", "main"], chiefRepo, tokens.chief);
        expect(chiefPush.code, `${chiefPush.stderr}\n${dumpWarnings(api)}`).toBe(0);

        // 丙进组后成功
        const added = await call(api.app, PEOPLE.members(groupId), {
          method: "PUT",
          cookie: chief.cookie,
          body: { userIds: [alice.user.id, bob.user.id, carol.user.id] },
        });
        expect(added.status).toBe(200);
        const carolAfter = await run(
          ["clone", "-q", url("alpha"), join(root, "carol2")],
          root,
          tokens.carol,
        );
        expect(carolAfter.code, `${carolAfter.stderr}\n${dumpWarnings(api)}`).toBe(0);

        // 乙出组后推送 404（手里那份克隆还在，推不进去）
        const removed = await call(api.app, PEOPLE.members(groupId), {
          method: "PUT",
          cookie: chief.cookie,
          body: { userIds: [alice.user.id, carol.user.id] },
        });
        expect(removed.status).toBe(200);
        await git(["commit", "-q", "--allow-empty", "-m", "bob again"], bobRepo, root);
        const bobPush2 = await run(["push", "-q", "origin", "main"], bobRepo, tokens.bob);
        expect(bobPush2.code).not.toBe(0);
        expect(bobPush2.stderr).toMatch(/not found|404/u);
      } finally {
        await close();
      }
    },
    HEAVY,
  );
});

describe("不做分支保护（规格 GA-14）", () => {
  it(
    "乙直推 main、推一个新分支、删这个分支、--force 改写 main：都成功，裸仓库里就是乙最后推上去的那个",
    async () => {
      const root = await roots.fresh();
      const { api, troupe, groupId, tokens, url, close } = await cast(root, []);
      const { alice, bob, chief } = troupe;
      try {
        const joined = await call(api.app, PEOPLE.members(groupId), {
          method: "PUT",
          cookie: chief.cookie,
          body: { userIds: [alice.user.id, bob.user.id] },
        });
        expect(joined.status, dumpWarnings(api)).toBe(200);
        const projectId = createdId(await create(api.app, alice.cookie, { slug: "alpha" }));

        const repo = join(root, "bob");
        const secret = tokens.bob.secret;
        const cloned = await gitHttp(["clone", "-q", url("alpha"), repo], root, {
          secret,
          work: root,
        });
        expect(cloned.code, cloned.stderr).toBe(0);
        // 带令牌的 git：失败时把 stderr 和应用的告警一起摊进断言
        const run = async (args: string[], what: string): Promise<string> => {
          const result = await gitHttp(args, repo, { secret, work: root });
          expect(result.code, `${what}：${result.stderr}\n${dumpWarnings(api)}`).toBe(0);
          return result.stdout.trim();
        };
        const commit = (message: string) =>
          git(["commit", "-q", "--allow-empty", "-m", message], repo, root);
        const remoteHead = (ref: string) =>
          run(["ls-remote", "-q", "--heads", "origin", ref], `读 ${ref}`);

        await commit("bob on main");
        await run(["push", "-q", "origin", "main"], "直推 main");
        await run(["branch", "feat"], "建分支");
        await run(["push", "-q", "origin", "feat"], "推新分支");
        expect(await remoteHead("feat"), "新分支在").not.toBe("");
        await run(["push", "-q", "origin", ":feat"], "删分支");
        expect(await remoteHead("feat"), "删掉的分支不在").toBe("");
        // 改写 main：退一步、另提一个，再强推（不是快进）
        await commit("to be rewritten");
        await git(["reset", "-q", "--hard", "HEAD~1"], repo, root);
        await commit("rewritten");
        await run(["push", "-q", "--force", "origin", "main"], "强推改写 main");
        const head = await run(["rev-parse", "HEAD"], "读 HEAD");
        const bare = await git(
          ["--git-dir", join(root, `${projectId}.git`), "rev-parse", "refs/heads/main"],
          root,
          root,
        );
        expect(bare.code, bare.stderr).toBe(0);
        expect(bare.stdout.trim()).toBe(head);
      } finally {
        await close();
      }
    },
    HEAVY,
  );
});
