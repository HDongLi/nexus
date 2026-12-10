import { randomBytes } from "node:crypto";
import { isUniqueViolation } from "@nexus/db";
import {
  ASSISTANT_CREATED,
  ASSISTANT_DELETED,
  ASSISTANT_UPDATED,
  type AssistantUpdatedChanges,
} from "./events.ts";
import {
  checkAssistant,
  type AssistantFields,
  type AssistantInput,
  type Invalid,
  type McpServerConfig,
} from "./assistant-rules.ts";
import type { AssistantRecord } from "./repo.ts";
import { toAssistantConfig, type AssistantConfig } from "./views.ts";
import { invalidateAssistantAvailability, isAssistantAvailable } from "./overview.ts";
import type { Caller, ResolvedDeps, SessionsContext } from "./shared.ts";
import { probeAssistant, type ProbeResult } from "./assistant-probe.ts";
import { seedAssistantsAtBoot, type SeedOutcome } from "./assistant-seed.ts";

/**
 * 助手的登记、改、删、清单（设计 04b「用例」与「表」，2026-12-02 T-0067）。业务规则只住在这里和
 * assistant-rules.ts（纯函数）；SQL 在 repo-assistants.ts（铁律 4）。访问级别由访问闸拦（admin），这里不再判。
 * 写库和发事件同一个事务（规格 A-69）。
 */

export type AssistantInvalid = Invalid;

/** 平台铸的编号：a- 加十二位十六进制（设计 04b「形状」）。 */
export function mintAssistantId(): string {
  return `a-${randomBytes(6).toString("hex")}`;
}

export type CreateAssistantResult =
  | { kind: "ok"; assistant: AssistantConfig }
  | { kind: "taken" }
  | AssistantInvalid;

export type UpdateAssistantResult =
  | { kind: "ok"; assistant: AssistantConfig }
  | { kind: "not_found" }
  | AssistantInvalid;

export type DeleteAssistantResult = { kind: "ok" } | { kind: "not_found" } | { kind: "in_use" };

/** 一行翻成接口上的十三个键（带此刻能不能用）。 */
async function viewOf(deps: ResolvedDeps, row: AssistantRecord): Promise<AssistantConfig> {
  return toAssistantConfig(row, await isAssistantAvailable(deps, row));
}

/** 管理员的清单：按创建时间升序，每条带此刻能不能用。 */
export async function listAssistantConfigs(deps: ResolvedDeps): Promise<AssistantConfig[]> {
  const rows = await deps.repo.listAll(deps.db);
  const assistants: AssistantConfig[] = [];
  for (const row of rows) assistants.push(await viewOf(deps, row));
  return assistants;
}

/** 现有字段和补丁并成一份完整输入，交规则整体判（「适配器用不上的键」在改的路上也就判得到）。 */
function mergedInput(current: AssistantRecord, patch: AssistantInput): AssistantInput {
  return {
    name: patch.name ?? current.name,
    adapter: patch.adapter ?? (current.adapter as AssistantInput["adapter"]),
    command: patch.command ?? (current.command as string[]),
    env: patch.env ?? (current.env as Record<string, string>),
    envNames: patch.envNames ?? (current.envNames as string[]),
    model: patch.model ?? current.model,
    effort: patch.effort ?? current.effort,
    resume: patch.resume ?? current.resume,
    skills: patch.skills ?? (Array.isArray(current.skills) ? (current.skills as string[]) : []),
    mcpServers:
      patch.mcpServers ??
      (Array.isArray(current.mcpServers) ? (current.mcpServers as McpServerConfig[]) : []),
  };
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * 真变了的键（事件的 changes）；一个都没变回 undefined。name、isDefault 记前后值；其余只记「变了」——
 * 命令里可能带路径，环境变量里可能带值（A-68，同 06a 对连接档案的做法）。
 */
export function changesOf(
  current: AssistantRecord,
  next: AssistantFields,
  isDefault: boolean,
): AssistantUpdatedChanges | undefined {
  const changes: AssistantUpdatedChanges = {};
  if (current.name !== next.name) changes.name = { from: current.name, to: next.name };
  if (current.isDefault !== isDefault)
    changes.isDefault = { from: current.isDefault, to: isDefault };
  if (current.adapter !== next.adapter) changes.adapter = { changed: true };
  if (!same(current.command, next.command)) changes.command = { changed: true };
  if (!same(current.env, next.env)) changes.env = { changed: true };
  if (!same(current.envNames, next.envNames)) changes.envNames = { changed: true };
  if (current.model !== next.model) changes.model = { changed: true };
  if (current.effort !== next.effort) changes.effort = { changed: true };
  if (current.resume !== next.resume) changes.resume = { changed: true };
  const currentSkills = Array.isArray(current.skills) ? current.skills : [];
  const currentMcp = Array.isArray(current.mcpServers) ? current.mcpServers : [];
  if (!same(currentSkills, next.skills)) changes.skills = { changed: true };
  if (!same(currentMcp, next.mcpServers)) changes.mcpServers = { changed: true };
  return Object.keys(changes).length === 0 ? undefined : changes;
}

/** 七样可改的里真变了才交给仓储写；只有默认变了就不写那七列。 */
function fieldsChanged(changes: AssistantUpdatedChanges): boolean {
  return Object.keys(changes).some((key) => key !== "isDefault");
}

/**
 * 登记：规则过了就插；编号被占用（撞主键）回 taken。表里一条默认都没有时，这条自动是默认（设计 04b「形状」）；
 * 请求明写 isDefault 的照请求。设默认是先清后立，一个事务。
 */
export async function createAssistant(
  ctx: SessionsContext,
  caller: Caller,
  input: AssistantInput,
  traceId: string | undefined,
): Promise<CreateAssistantResult> {
  const { db, repo } = ctx.deps;
  const checked = checkAssistant(input);
  if (checked.kind === "invalid") return checked;
  const id = input.id ?? mintAssistantId();
  try {
    const record = await db.transaction(async (tx) => {
      const existing = await repo.count(tx);
      const isDefault = input.isDefault ?? existing === 0;
      if (isDefault) await repo.clearDefault(tx, id);
      const at = ctx.now();
      const inserted = await repo.insert(tx, {
        id,
        ...checked.value,
        isDefault,
        createdById: caller.id,
        createdAt: at,
        updatedAt: at,
      });
      await ctx.emit(
        tx,
        ASSISTANT_CREATED,
        id,
        { assistantId: id, name: inserted.name, adapter: inserted.adapter, actorId: caller.id },
        traceId,
      );
      return inserted;
    });
    return { kind: "ok", assistant: await viewOf(ctx.deps, record) };
  } catch (err) {
    // 应用层不先查后写：撞上主键就是另一个请求先用了这个编号。
    if (isUniqueViolation(err)) return { kind: "taken" };
    throw err;
  }
}

/**
 * 改：没带的键保持原值；一样都没变回 ok、什么都不写、不发；变了就比较并交换、挪更新时间、发事件，一个事务。
 * 设默认是一条事务里先清后立：并发两个请求的输家重读后回 200（设计 04b「表」）。
 */
export async function updateAssistant(
  ctx: SessionsContext,
  caller: Caller,
  id: string,
  patch: AssistantInput,
  traceId: string | undefined,
): Promise<UpdateAssistantResult> {
  const { db, repo } = ctx.deps;
  return db.transaction(async (tx) => {
    // 写用例的行读取在事务里：事件的 changes.from 以这里读到的那次为准。
    const current = await repo.findById(tx, id);
    if (current === undefined) return { kind: "not_found" } as const;
    const checked = checkAssistant(mergedInput(current, patch));
    if (checked.kind === "invalid") return checked;
    const isDefault = patch.isDefault ?? current.isDefault;
    const changes = changesOf(current, checked.value, isDefault);
    if (changes === undefined) return { kind: "ok", assistant: await viewOf(ctx.deps, current) };
    const at = ctx.now();
    const wrote = fieldsChanged(changes) ? await repo.update(tx, id, checked.value, at) : true;
    // 比较并交换没写上：这几毫秒里被别人改成了和新值一样。重读一行回给调用方，不发事件。
    if (!wrote) {
      const fresh = await repo.findById(tx, id);
      return fresh === undefined
        ? ({ kind: "not_found" } as const)
        : { kind: "ok", assistant: await viewOf(ctx.deps, fresh) };
    }
    if (changes.isDefault !== undefined) {
      await repo.clearDefault(tx, id);
      await repo.setDefault(tx, id, isDefault, at);
    }
    await ctx.emit(
      tx,
      ASSISTANT_UPDATED,
      id,
      { assistantId: id, actorId: caller.id, changes },
      traceId,
    );
    const record: AssistantRecord = { ...current, ...checked.value, isDefault, updatedAt: at };
    return { kind: "ok", assistant: await viewOf(ctx.deps, record) };
  });
}

/**
 * 删：还有没收起的会话在用它就回 in_use（409 sessions_assistant_in_use），不动；否则删行、发事件，一个事务。
 */
export async function deleteAssistant(
  ctx: SessionsContext,
  caller: Caller,
  id: string,
  traceId: string | undefined,
): Promise<DeleteAssistantResult> {
  const { db, repo } = ctx.deps;
  return db.transaction(async (tx) => {
    const current = await repo.findById(tx, id);
    if (current === undefined) return { kind: "not_found" } as const;
    if (await repo.inUseBySession(tx, id)) return { kind: "in_use" } as const;
    await repo.delete(tx, id);
    await ctx.emit(
      tx,
      ASSISTANT_DELETED,
      id,
      { assistantId: id, name: current.name, actorId: caller.id },
      traceId,
    );
    return { kind: "ok" } as const;
  });
}

/** 助手管理在门面上的那几个方法（2026-12-02 T-0067）。单独立一个接口、一个工厂：service.ts 贴着 300 行的上限。 */
export interface AssistantService {
  /** 管理员的清单：十三键，按创建时间升序。访问级别在路由那一层（admin）。 */
  listAssistantConfigs(): Promise<AssistantConfig[]>;
  createAssistant(
    caller: Caller,
    input: AssistantInput,
    traceId: string | undefined,
  ): Promise<CreateAssistantResult>;
  updateAssistant(
    caller: Caller,
    id: string,
    patch: AssistantInput,
    traceId: string | undefined,
  ): Promise<UpdateAssistantResult>;
  deleteAssistant(
    caller: Caller,
    id: string,
    traceId: string | undefined,
  ): Promise<DeleteAssistantResult>;
  /** 试一下（设计 04b 待裁点 10）：读那一条、探一次。至多 30 秒（probeTimeoutMs 可拨）。不写库、不发事件。 */
  probeAssistant(id: string, traceId: string | undefined): Promise<ProbeResult>;
  /** 启动时灌种子（设计 04b「和启动配置的关系」）：排在迁移之后、对账之前。不抛错。 */
  seedAssistantsAtBoot(): Promise<SeedOutcome>;
}

export function createAssistantService(deps: ResolvedDeps, ctx: SessionsContext): AssistantService {
  return {
    listAssistantConfigs: () => listAssistantConfigs(deps),
    createAssistant: (caller, input, traceId) => createAssistant(ctx, caller, input, traceId),
    updateAssistant: (caller, id, patch, traceId) =>
      updateAssistant(ctx, caller, id, patch, traceId),
    deleteAssistant: (caller, id, traceId) => deleteAssistant(ctx, caller, id, traceId),
    async probeAssistant(id, traceId) {
      const assistant = await deps.repo.findById(deps.db, id);
      if (assistant === undefined) return { kind: "not_found" } as const;
      // 调 probeAssistant 时主动刷新可用性缓存（2026-12-10 T-0113 设计 1A §1.2）。
      invalidateAssistantAvailability(deps, assistant.id);
      const result = await probeAssistant(
        {
          launcher: deps.launcher,
          apiBase: deps.apiBase ?? "",
          log: deps.log,
          openhands: deps.openhands,
          projectsRoot: deps.projectsRoot,
          dataDir: deps.dataDir,
          ...(deps.probeTimeoutMs === undefined ? {} : { timeoutMs: deps.probeTimeoutMs }),
        },
        assistant,
        traceId,
      );
      invalidateAssistantAvailability(deps, assistant.id);
      return result;
    },
    seedAssistantsAtBoot: () => seedAssistantsAtBoot(deps),
  };
}
