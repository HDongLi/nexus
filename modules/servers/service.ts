import type { Connection } from "./executor.ts";
import { recordReachability, verify, type RecordOutcome } from "./reachability.ts";
import { create, get, list, remove, update } from "./registry.ts";
import type { Reachability, ServerRecord } from "./repo.ts";
import { connectionOf, factsOf, getSettings, setSettings } from "./settings.ts";
import {
  type Caller,
  type CreateServerInput,
  type CreateServerResult,
  type GroupServersResult,
  type RemoveServerResult,
  type ServerFacts,
  type ServerSettings,
  type ServersContext,
  type SetSettingsResult,
  type UpdateServerInput,
  type UpdateServerResult,
  type VerifyResult,
} from "./shared.ts";
import { listGroupServers, setGroupServers } from "./visibility.ts";

/**
 * 服务器模块的用例：清单、读、登记、改、删、设置、验证连接、一个组的可见服务器、记验活。
 * 这一行到 300 行是上限，超了就拆，不调限额（任务书 P11）。
 *
 * 出口的三样（设计 06a「出口」，第二波只认它们）：`canSee`、`connectionOf`，和模块对象上的 `executor`。
 * 它们现在就这样，不加也不改签名；第二波若还要只读小口，照只增不改的先例另加。
 * 2026-11-30 第二波照这条先例加了 `factsOf`（设计 06b 裁决第 9 题）：只增，上面三样一字没动。
 */
export interface ServersService {
  /** 看得见的服务器，按名字升序。只读库，不探远端。 */
  list(caller: Caller): Promise<ServerRecord[]>;
  /** 读单条；看不见和不存在都回 undefined。只读库。 */
  get(caller: Caller, id: string): Promise<ServerRecord | undefined>;
  /** 看不看得见一台服务器（规格 RL-15）。异步，只读库；不存在也算看不见。库抛了就往上抛，不吞。 */
  canSee(caller: Caller, serverId: string): Promise<boolean>;
  /** 连接档案（规格 RL-13）。异步，只读库；没配、或服务器不存在回 undefined——这不是错。 */
  connectionOf(serverId: string): Promise<Connection | undefined>;
  /**
   * 服务器的名字和应用根目录（设计 06b 裁决第 9 题，2026-11-30 第二波只增）：发布发起那一刻记名字、拼远端路径用。
   * 异步，只读库；服务器不存在回 undefined——这不是错。
   */
  factsOf(serverId: string): Promise<ServerFacts | undefined>;
  create(
    caller: Caller,
    input: CreateServerInput,
    traceId?: string | undefined,
  ): Promise<CreateServerResult>;
  update(
    caller: Caller,
    id: string,
    input: UpdateServerInput,
    traceId?: string | undefined,
  ): Promise<UpdateServerResult>;
  remove(caller: Caller, id: string, traceId?: string | undefined): Promise<RemoveServerResult>;
  /** 读一台的连接设置；服务器不在回 undefined。 */
  getSettings(id: string): Promise<ServerSettings | undefined>;
  setSettings(
    actorId: string,
    id: string,
    input: ServerSettings,
    traceId?: string | undefined,
  ): Promise<SetSettingsResult>;
  /** 验证连接（规格 RL-20）。actorId 用不上（翻转的事件只带 serverId），留着是对着设计的签名。 */
  verify(actorId: string, id: string, traceId?: string | undefined): Promise<VerifyResult>;
  /** 一个组看得见的服务器：读、整体替换（规格 RL-16）。actorId 是操作者的账号编号。 */
  listGroupServers(groupId: string): Promise<GroupServersResult>;
  setGroupServers(
    actorId: string,
    groupId: string,
    serverIds: string[],
    traceId?: string | undefined,
  ): Promise<GroupServersResult>;
  /**
   * 记一次探测结果（设计 06a「出口」）：按探的那一份档案 probed 把结果记到服务器上、按翻转发事件。
   * 回 flipped 是翻转了；回 gone、profile_changed、contended 是没记——探完之后档案换了（含清掉）就丢，
   * 旧主机的结果不记到新档案上（2026-11-30 审查 D-01）。
   * 第二波若把健康探测和验活并成一轮，用它记那一轮顺带得到的通断；不并就不碰。
   */
  recordReachability(
    id: string,
    probed: Connection,
    result: Exclude<Reachability, "unknown">,
    traceId?: string | undefined,
  ): Promise<RecordOutcome>;
  /** 启动后看一眼要不要约第一轮（规格 RL-21）。 */
  startKeepalive(): Promise<void>;
  /** 关停：清定时器、中止在跑的那一轮，不改任何服务器的状态。 */
  shutdown(): Promise<void>;
}

/** 用例要回调定时器的两处：写完设置、删完之后重估；启动、关停。 */
export interface KeepaliveHooks {
  resync(): Promise<void>;
  start(): Promise<void>;
  shutdown(): Promise<void>;
}

export function createServersService(ctx: ServersContext, hooks: KeepaliveHooks): ServersService {
  return {
    list: (caller) => list(ctx, caller),
    get: (caller, id) => get(ctx, caller, id),
    canSee: async (caller, id) => (await get(ctx, caller, id)) !== undefined,
    connectionOf: (id) => connectionOf(ctx, id),
    factsOf: (id) => factsOf(ctx, id),
    create: (caller, input, traceId) => create(ctx, caller, input, traceId),
    update: (caller, id, input, traceId) => update(ctx, caller, id, input, traceId),
    remove: (caller, id, traceId) => remove(ctx, caller, id, traceId, hooks.resync),
    getSettings: (id) => getSettings(ctx, id),
    setSettings: (actorId, id, input, traceId) =>
      setSettings(ctx, actorId, id, input, traceId, hooks.resync),
    verify: (_actorId, id, traceId) => verify(ctx, id, traceId),
    listGroupServers: (groupId) => listGroupServers(ctx, groupId),
    setGroupServers: (actorId, groupId, serverIds, traceId) =>
      setGroupServers(ctx, actorId, groupId, serverIds, traceId),
    recordReachability: (id, probed, result, traceId) =>
      recordReachability(ctx, id, probed, result, traceId),
    startKeepalive: () => hooks.start(),
    shutdown: () => hooks.shutdown(),
  };
}
