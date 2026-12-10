import type { Tx } from "@nexus/db";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProjectsService } from "../service.ts";
import {
  callerScope,
  editCallerScope,
  type Caller,
  type GroupExists,
  type ProjectDeletionChecks,
  type ProjectIdentityQueries,
  type Visibility,
} from "../shared.ts";
import type { EraseRepository } from "../repository.ts";
import {
  ALICE,
  createClock,
  createFakeErase,
  createFakeEventLog,
  createFakeGit,
  createFakeLog,
  createFakeRepo,
  fakeDb,
  type Clock,
  type FakeErase,
  type FakeEventLog,
  type FakeGit,
  type FakeLog,
  type FakeRepo,
} from "./fake.ts";

/**
 * 单元测试的装配：真的用例 + 全套内存替身。仓库根目录是一个真的临时目录（建仓要在里面写文件），
 * 用完由 removeAll 删掉。只有测试会 import。
 */

export const CHIEF_ID = "10000000-0000-4000-8000-000000000002";
export const BOB_ID = "10000000-0000-4000-8000-000000000003";
/** 甲：普通账号，不在任何组里。 */
export const ALICE_CALLER: Caller = { id: ALICE, isAdmin: false, groupIds: [] };
/** 管理员。 */
export const CHIEF: Caller = { id: CHIEF_ID, isAdmin: true, groupIds: [] };
/** 乙：另一个普通账号，不在任何组里。 */
export const BOB: Caller = { id: BOB_ID, isAdmin: false, groupIds: [] };

/** 删除前的三句查询都回「没有」：什么都挡不住，删除一路走到底（规格 P-39 的基线）。 */
export const NOTHING_BLOCKING: ProjectDeletionChecks = {
  sessions: async () => ({ runningSessions: 0, activeSandboxes: 0 }),
  bindings: async () => ({ enabledBindings: 0, runningReleases: 0 }),
  tasks: async () => ({ openTasks: 0 }),
};

export interface Harness {
  service: ReturnType<typeof createProjectsService>;
  repo: FakeRepo;
  eventLog: FakeEventLog;
  git: FakeGit;
  log: FakeLog;
  clock: Clock;
  tx: Tx;
  root: string;
  /** 删仓库目录那一步的替身：记调用、可按步骤失败，底下是真的改名和删除。 */
  erase: FakeErase;
  removeAll(): Promise<void>;
}

export async function setup(
  options: {
    seed?: Parameters<typeof createFakeRepo>[0];
    git?: FakeGit;
    canSee?: Visibility;
    canEdit?: Visibility;
    /** 「组在不在」的桩。缺省恒真：单元测试不关心组。 */
    groupExists?: GroupExists;
    aclQueries?: ProjectIdentityQueries;
    /** 设了就换掉仓储（造「查重之后撞上唯一约束」那种交错）。 */
    repo?: FakeRepo;
    /** 删除前的三句查询。缺省都回「没有」。 */
    deletionChecks?: ProjectDeletionChecks;
    /** 删仓库目录那一步。缺省是记调用的替身（底下是真的）；只想要真实现就传 { run: eraseRepository.run }。 */
    erase?: EraseRepository;
  } = {},
): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "nexus-projects-unit-"));
  const tx = { fake: "tx" } as unknown as Tx;
  const git = options.git ?? createFakeGit();
  const clock = createClock();
  const log = createFakeLog();
  const eventLog = createFakeEventLog();
  const repo = options.repo ?? createFakeRepo(options.seed);
  const erase = createFakeErase(options.erase);
  const service = createProjectsService({
    db: fakeDb(tx),
    repo,
    eventLog,
    root,
    git,
    canSee: options.canSee ?? callerScope,
    canEdit: options.canEdit ?? options.canSee ?? editCallerScope,
    groupExists: options.groupExists ?? (async () => true),
    ...(options.aclQueries === undefined ? {} : { aclQueries: options.aclQueries }),
    deletionChecks: options.deletionChecks ?? NOTHING_BLOCKING,
    erase,
    log,
    now: clock.now,
  });
  return {
    service,
    repo,
    eventLog,
    git,
    log,
    clock,
    tx,
    root,
    erase,
    removeAll: () => rm(root, { recursive: true, force: true }),
  };
}

/** 根目录下有什么（不递归，排好序）；目录不在就是空。 */
export async function listing(dir: string): Promise<string[]> {
  return readdir(dir).catch(() => []);
}
