import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Db } from "@nexus/db";
import { createSessionsModule } from "./index.ts";
import {
  createSessionsRepo,
  type SandboxPatch,
  type SessionPatch,
  type SessionRow,
  type SessionsRepo,
} from "./repo.ts";
import type { Caller, ProcessLauncher, SessionsDeps, SessionsLog } from "./shared.ts";

/**
 * 模块侧的配额缺省（规格 A-24、A-45 的「缺省」半边；2026-11-29 补，审查 D-04）：
 * 应用层配置（CHAT_QUOTA/SANDBOX_QUOTA）的缺省在 apps/api 的 config.test.ts；
 * 这里钉的是模块接缝上的 `?? 3` / `?? 2`——compose 不传时模块自己也不能飘。
 * 断的是配额闸的两侧：到数 409 配额、差一个就放行过闸（走到拉起/git 才失败）。
 */

const CALLER: Caller = { id: "00000000-0000-4000-8000-00000000c11e", isAdmin: false, groupIds: [] };
const PROJECT_ID = "00000000-0000-4000-8000-00000000c22e";
const SESSION_ID = "00000000-0000-4000-8000-00000000c33e";

function chatRow(): SessionRow {
  const at = new Date(0);
  return {
    id: SESSION_ID,
    projectId: PROJECT_ID,
    kind: "chat",
    name: "主聊天位",
    assistant: "node",
    sandboxId: null,
    status: "stopped",
    working: false,
    createdById: null,
    contextId: "ctx",
    createdAt: at,
    lastActivityAt: at,
    lastSeq: 0,
    lastExitAt: null,
    lastExitCode: null,
    lastExitReason: null,
    archivedAt: null,
  };
}

/** 只接被测路径会用到的几根线，其余借用真实现占位（不会被调到：调到就会碰假 db）。 */
function repoWith(running: { chats: number; sandboxes: number }): SessionsRepo {
  const real = createSessionsRepo();
  const row = chatRow();
  return {
    ...real,
    findSessionById: async () => row,
    countChatsInStatuses: async () => running.chats,
    // 幂等查按任务名找：被测的任务名「t-1」没人占，占位只走计数这条线。
    findActiveByTask: async () => undefined,
    countRunningSandboxes: async () => running.sandboxes,
    // 助手清单 2026-12-02 T-0067 起从库读（规格 A-07 勘误）：这里给一条指向 node 的，可用性那一步过得了。
    listAll: async () => [
      {
        id: "node",
        name: "node",
        adapter: "ndjson",
        command: [process.execPath],
        env: {},
        envNames: [],
        model: "",
        effort: "",
        resume: true,
        isDefault: true,
        createdById: null,
        createdAt: new Date(0),
        updatedAt: new Date(0),
      },
    ],
    insertCredential: async () => undefined,
    deleteCredentialsOfSession: async () => undefined,
    updateSession: async (_ex: unknown, _id: unknown, _patch: SessionPatch) => undefined,
    updateSandbox: async (_ex: unknown, _id: unknown, _patch: SandboxPatch) => undefined,
  };
}

/** 当场抛错的拉起器：配额闸放行后一路走到拉起，按 start_failed 认（不是 quota_exceeded）。 */
const throwingLauncher: ProcessLauncher = () => {
  throw new Error("桩：拉起当场失败");
};

/** git 桩：配置的 git 一跑就抛——沙盒闸放行后第一件事就是问 git 基线，按这个错认「过了闸」。 */
const throwingGit = {
  run: async () => {
    throw new Error("桩：git 不该被跑到配额闸里");
  },
};

const quietLog: SessionsLog = { warn: () => undefined, error: () => undefined };

function stubDeps(repo: SessionsRepo, projectsRoot: string): SessionsDeps {
  return {
    db: {} as Db,
    repo,
    eventLog: {
      emit: async () => {
        throw new Error("桩：不该发事件");
      },
    },
    projectsRoot,
    dataDir: projectsRoot,
    git: throwingGit,
    canSeeProject: async () => true,
    listVisibleProjects: async () => [],
    slugOf: async () => "s",
    projectRepoPath: () => join(projectsRoot, "bare.git"),
    launcher: throwingLauncher,
    extractWorkspace: async () => undefined,
    log: quietLog,
    now: () => new Date(0),
  };
}

describe("配额的模块侧缺省（A-24 聊天位 3、A-45 沙盒 2）", () => {
  it("chatQuota 不传：在跑 3 个就到缺省上限，建第四个回 quota_exceeded", async () => {
    const { service } = createSessionsModule(
      stubDeps(repoWith({ chats: 3, sandboxes: 0 }), "unused"),
    );
    const result = await service.startSession(CALLER, PROJECT_ID, SESSION_ID, {}, undefined);
    expect(result).toEqual({ kind: "quota_exceeded" });
  });

  it("chatQuota 不传：在跑 2 个（差一个到缺省 3）放行过闸，一路走到拉起才失败", async () => {
    const { service } = createSessionsModule(
      stubDeps(repoWith({ chats: 2, sandboxes: 0 }), "unused"),
    );
    const result = await service.startSession(CALLER, PROJECT_ID, SESSION_ID, {}, undefined);
    expect(result).toEqual({ kind: "start_failed" });
  });

  it("sandboxQuota 不传：在役 2 个就到缺省上限，建第三个回 quota_exceeded", async () => {
    const { service } = createSessionsModule(
      stubDeps(repoWith({ chats: 0, sandboxes: 2 }), "unused"),
    );
    const result = await service.createSandbox(CALLER, PROJECT_ID, { task: "t-1" }, undefined);
    expect(result).toEqual({ kind: "quota_exceeded" });
  });

  it("sandboxQuota 不传：在役 1 个（差一个到缺省 2）放行过闸，问 git 基线才失败", async () => {
    const projectsRoot = await mkdtemp(join(tmpdir(), "nexus-quota-defaults-"));
    try {
      const { service } = createSessionsModule(
        stubDeps(repoWith({ chats: 0, sandboxes: 1 }), projectsRoot),
      );
      // 过了闸的第一件事是问 git（桩抛错）；错误从用例里冒出来，不是配额的话。
      await expect(
        service.createSandbox(CALLER, PROJECT_ID, { task: "t-1" }, undefined),
      ).rejects.toThrow(/git 不该被跑到配额闸里/);
    } finally {
      await rm(projectsRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
