import type { Db } from "@nexus/db";
import type { FaceMode } from "@nexus/identity";
import { createFakeServerExecutor } from "@nexus/deploy";
import { createFakeExecutor } from "@nexus/servers";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shutdownApp } from "../shutdown.ts";
import { bindingIdOf, releaseIdOf } from "./deploy-tables.ts";
import { declaration } from "./deploy-endpoints.ts";
import { ownHost } from "./deploy-flow.ts";
import { basic, createToken, gitCall, type GitReply, type Token } from "./git-stage.ts";
import { boot, call, clock, type CallOptions, type Reply, type TestApp } from "./kit.ts";
import { git, signIn, type Session } from "./projects.ts";
import { queueTimers } from "./queue-stage.ts";
import { TEST_ASSISTANTS } from "./sessions.ts";

/**
 * 两级管理员（T-0115，设计 2A §7.2）多部署面集成测试舞台：
 * 同一份内存库与临时仓库根上可按 faceMode ("all" | "dev" | "prod") 拉起真实组合根应用，
 * 提供 chief（系统管理员）、alice / bob / carol / dave / eve（普通用户）登录会话与 Git 令牌。
 */

export interface Actor extends Session {
  id: string;
  token: Token;
  req(app: TestApp["app"], path: string, options?: Omit<CallOptions, "cookie">): Promise<Reply>;
  gitGet(app: TestApp["app"], path: string): Promise<GitReply>;
}

export interface TwoTierWorld {
  db: Db;
  root: string;
  projectsRoot: string;
  dataDir: string;
  chief: Actor;
  alice: Actor;
  bob: Actor;
  carol: Actor;
  dave: Actor;
  eve: Actor;
  mount(faceMode: FaceMode): Promise<{ api: TestApp; close(): Promise<void> }>;
  deployProject(api: TestApp, projectId: string, prefix: string): Promise<string>;
  cleanup(): Promise<void>;
}

export async function createTwoTierWorld(db: Db): Promise<TwoTierWorld> {
  const root = await mkdtemp(join(tmpdir(), "nexus-two-tier-"));
  const projectsRoot = join(root, "projects");
  const dataDir = join(root, "data");
  const previewRoot = join(root, "previews");
  const docsRoot = join(root, "docs");
  const time = clock();
  const base = createFakeExecutor({ now: time.now });
  const fakeDeploy = createFakeServerExecutor({ base: base.executor, now: time.now });

  const opened: TestApp[] = [];
  const mount = async (faceMode: FaceMode) => {
    const timers = queueTimers(time);
    const api = await boot({
      db,
      clock: time,
      faceMode,
      projectsRoot,
      dataDir,
      previewRoot,
      projectDocsRoot: docsRoot,
      assistants: TEST_ASSISTANTS,
      servers: { executor: base.executor, timers },
      deploy: { executor: fakeDeploy.executor, timers, onReleaseSucceeded: null },
      dataMap: { backup: null, timers },
      queue: { timers },
      inspection: { timers },
      projectDocs: { timers },
      previewRelay: { timers },
    });
    opened.push(api);
    return {
      api,
      async close() {
        const idx = opened.indexOf(api);
        if (idx >= 0) opened.splice(idx, 1);
        await shutdownApp(api, { close: async () => undefined });
      },
    };
  };

  // 用一套临时 all 实例完成全员登录与个人访问令牌签发（会话与 PAT 均落库，后续各面共用同一库对账）
  const bootstrap = await mount("all");
  const buildActor = async (username: string, isAdmin = false): Promise<Actor> => {
    const session = await signIn(db, bootstrap.api.app, username, isAdmin);
    const token = await createToken(bootstrap.api.app, session.cookie, `${username}-pat`);
    return {
      ...session,
      id: session.user.id,
      token,
      req: (app, path, options = {}) => call(app, path, { ...options, cookie: session.cookie }),
      gitGet: (app, path) => gitCall(app, path, { headers: basic(token.secret, username) }),
    };
  };
  const chief = await buildActor("chief", true);
  const alice = await buildActor("alice");
  const bob = await buildActor("bob");
  const carol = await buildActor("carol");
  const dave = await buildActor("dave");
  const eve = await buildActor("eve");
  await bootstrap.close();

  const deployProject = async (api: TestApp, projectId: string, prefix: string) => {
    const work = await mkdtemp(join(tmpdir(), "nexus-two-tier-push-"));
    const gitEnv = {
      GIT_AUTHOR_NAME: "tester",
      GIT_AUTHOR_EMAIL: "tester@example.test",
      GIT_COMMITTER_NAME: "tester",
      GIT_COMMITTER_EMAIL: "tester@example.test",
    };
    try {
      await git(["clone", join(projectsRoot, `${projectId}.git`), work], undefined, gitEnv);
      await writeFile(join(work, "nexus.deploy.json"), declaration(), "utf8");
      await git(["add", "-A"], work, gitEnv);
      await git(["commit", "-m", "add deploy manifest"], work, gitEnv);
      await git(["push", "origin", "HEAD:main"], work, gitEnv);
    } finally {
      await rm(work, { recursive: true, force: true }).catch(() => undefined);
    }

    const srvRes = await chief.req(api.app, "/api/v1/servers", {
      method: "POST",
      body: { name: `${prefix}-srv` },
    });
    const serverId = (srvRes.body as { server: { id: string } }).server.id;
    const setRes = await chief.req(api.app, `/api/v1/servers/${serverId}/settings`, {
      method: "PUT",
      body: { connection: ownHost(prefix), appRoot: "/srv/apps" },
    });
    if (setRes.status !== 200) {
      throw new Error(`配置服务器失败：${String(setRes.status)} ${JSON.stringify(setRes.body)}`);
    }
    const bindRes = await chief.req(api.app, "/api/v1/bindings", {
      method: "POST",
      body: { projectId, serverId },
    });
    const bindingId = bindingIdOf(bindRes);
    const relRes = await chief.req(api.app, `/api/v1/bindings/${bindingId}/releases`, {
      method: "POST",
    });
    releaseIdOf(relRes);
    await api.deploy.service.whenIdle();
    return serverId;
  };

  return {
    db,
    root,
    projectsRoot,
    dataDir,
    chief,
    alice,
    bob,
    carol,
    dave,
    eve,
    mount,
    deployProject,
    async cleanup() {
      for (const api of opened.splice(0)) {
        await shutdownApp(api, { close: async () => undefined }).catch(() => undefined);
      }
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}
