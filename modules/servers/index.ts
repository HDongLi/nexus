import { bind, fail, requireUser, type AnyRouteBinding, type AppEnv } from "@nexus/http-kit";
import type { Context } from "hono";
import { serversErrorCodes } from "./codes.ts";
import type { Invalid } from "./shared.ts";
import { createKeepalive } from "./keepalive.ts";
import {
  createRoute,
  deleteRoute,
  getGroupServersRoute,
  getRoute,
  getSettingsRoute,
  listRoute,
  setGroupServersRoute,
  setSettingsRoute,
  updateRoute,
  verifyRoute,
} from "./routes.ts";
import { toServer } from "./registry.ts";
import { runRound } from "./reachability.ts";
import { createServersService, type ServersService } from "./service.ts";
import {
  createServersContext,
  resolveServersDeps,
  type Caller,
  type ServersDeps,
} from "./shared.ts";
import type { Executor } from "./executor.ts";

/** 模块交给应用挂载的东西：绑好处理函数的路由、用例、验活、执行器。 */
export interface ServersModule {
  bindings: readonly AnyRouteBinding[];
  service: ServersService;
  keepalive: ReturnType<typeof createKeepalive>;
  /** 一个无状态的实例：验活、验证连接、发布的七步共用（设计 06a「出口」的第三样）。 */
  executor: Executor;
}

/**
 * 看不见和不存在的回应逐字相同，所以两者走同一句话、同一个码（规格 RL-05）。
 * 旧系统看不见回 403 并说明它属于谁，等于告诉人「这台服务器存在」。
 */
const NOT_FOUND_MESSAGE = "没有这个服务器";
const GROUP_NOT_FOUND_MESSAGE = "没有这个用户组";
const NAME_TAKEN_MESSAGE = "这个名字已经被占用了，换一个（比较时不分大小写）";
const HAS_BINDINGS_MESSAGE = "这台服务器上还有工程绑着。先把那些绑定移走，再移除服务器";
const UNCONFIGURED_MESSAGE = "平台没有配部署钥匙，或者这台服务器没有配连接档案";

/** 每条管理路由（admin）取操作者的编号给用例发事件。 */
const actor = (c: Context<AppEnv>): string => requireUser(c).id;

/**
 * 本模块唯一出口（任务书 §5.3）。别的模块和应用只准 import 这一个文件，依赖方向检查会拦下伸进来的手。
 * 处理函数只做三件事：解析入参、调用用例、把结果交回去。看不见和不存在回同一句话、同一个码（规格 RL-05）。
 */
export function createServersModule(deps: ServersDeps): ServersModule {
  const resolved = resolveServersDeps(deps);
  const ctx = createServersContext(resolved);
  // 验活在组合根构造模块时建，createServersModule 把它交出来（设计 06a「验活」）。
  // 约不约看两个条件：平台配了部署钥匙（执行器说配好了），且有配了档案的服务器（裁决第 9 题）。
  const keepalive = createKeepalive({
    runRound: (round) => runRound(ctx, round),
    shouldRun: async () => {
      if (!resolved.executor.configured) return false;
      return resolved.repo.hasAnyWithProfile(resolved.db);
    },
    timers: resolved.timers,
    keepaliveMs: resolved.tuning.keepaliveMs,
    shutdownWaitMs: resolved.tuning.shutdownWaitMs,
    log: resolved.log,
  });
  const service = createServersService(ctx, {
    resync: () => keepalive.sync(),
    start: () => keepalive.sync(),
    shutdown: () => keepalive.shutdown(),
  });

  const caller = (c: Context<AppEnv>): Caller => ({
    ...requireUser(c),
    groupIds: c.get("groupIds") ?? [],
  });
  const notFound = (c: Context<AppEnv>) => fail(c, 404, "not_found", NOT_FOUND_MESSAGE);
  const groupNotFound = (c: Context<AppEnv>) => fail(c, 404, "not_found", GROUP_NOT_FOUND_MESSAGE);
  const invalid = (c: Context<AppEnv>, result: Invalid) =>
    fail(c, 400, "invalid_request", "请求参数不合法", { field: result.field });
  const traceId = (c: Context<AppEnv>) => c.get("requestId");
  const serverJson = (
    c: Context<AppEnv>,
    server: Parameters<typeof toServer>[0],
    status: 200 | 201,
  ) => c.json({ server: toServer(server) }, status);

  return {
    service,
    keepalive,
    executor: resolved.executor,
    bindings: [
      bind(listRoute, async (c) => {
        const servers = await service.list(caller(c));
        return c.json({ servers: servers.map(toServer) }, 200);
      }),
      bind(createRoute, async (c) => {
        const result = await service.create(caller(c), c.req.valid("json"), traceId(c));
        if (result.kind === "ok") return serverJson(c, result.server, 201);
        if (result.kind === "name_taken")
          return fail(c, 409, serversErrorCodes.nameTaken, NAME_TAKEN_MESSAGE);
        return invalid(c, result);
      }),
      bind(getRoute, async (c) => {
        const server = await service.get(caller(c), c.req.valid("param").serverId);
        return server === undefined ? notFound(c) : serverJson(c, server, 200);
      }),
      bind(updateRoute, async (c) => {
        const result = await service.update(
          caller(c),
          c.req.valid("param").serverId,
          c.req.valid("json"),
          traceId(c),
        );
        if (result.kind === "ok") return serverJson(c, result.server, 200);
        if (result.kind === "name_taken")
          return fail(c, 409, serversErrorCodes.nameTaken, NAME_TAKEN_MESSAGE);
        if (result.kind === "not_found") return notFound(c);
        return invalid(c, result);
      }),
      bind(deleteRoute, async (c) => {
        const result = await service.remove(caller(c), c.req.valid("param").serverId, traceId(c));
        if (result.kind === "ok") return c.json({ ok: true }, 200);
        if (result.kind === "has_bindings") {
          return fail(c, 409, serversErrorCodes.hasBindings, HAS_BINDINGS_MESSAGE);
        }
        return notFound(c);
      }),
      bind(getSettingsRoute, async (c) => {
        const settings = await service.getSettings(c.req.valid("param").serverId);
        return settings === undefined ? notFound(c) : c.json({ settings }, 200);
      }),
      bind(setSettingsRoute, async (c) => {
        const result = await service.setSettings(
          actor(c),
          c.req.valid("param").serverId,
          c.req.valid("json"),
          traceId(c),
        );
        if (result.kind === "ok") return c.json({ settings: result.settings }, 200);
        if (result.kind === "not_found") return notFound(c);
        return invalid(c, result);
      }),
      bind(verifyRoute, async (c) => {
        // 平台用不了连服务器的工具时用例往上抛：由应用的错误处理回 500，日志带着请求号点名可执行文件。
        const result = await service.verify(actor(c), c.req.valid("param").serverId, traceId(c));
        if (result.kind === "ok") return c.json({ ok: true, latencyMs: result.latencyMs }, 200);
        if (result.kind === "failed") return c.json({ ok: false, reason: result.reason }, 200);
        if (result.kind === "unconfigured") {
          return fail(c, 409, serversErrorCodes.unconfigured, UNCONFIGURED_MESSAGE);
        }
        return notFound(c);
      }),
      bind(getGroupServersRoute, async (c) => {
        const result = await service.listGroupServers(c.req.valid("param").groupId);
        if (result.kind === "ok") return c.json({ serverIds: result.serverIds }, 200);
        return groupNotFound(c);
      }),
      bind(setGroupServersRoute, async (c) => {
        const result = await service.setGroupServers(
          actor(c),
          c.req.valid("param").groupId,
          c.req.valid("json").serverIds,
          traceId(c),
        );
        if (result.kind === "ok" || result.kind === "no_change") {
          return c.json({ serverIds: result.serverIds }, 200);
        }
        if (result.kind === "unknown_server") {
          return fail(c, 400, "invalid_request", "服务器编号里有不存在的");
        }
        return groupNotFound(c);
      }),
    ],
  };
}

export { serversContract } from "./routes.ts";
export { serversErrorCodes } from "./codes.ts";
export { createServersRepo } from "./repo.ts";
export { createServersService } from "./service.ts";
export type { KeepaliveHooks, ServersService } from "./service.ts";
export { createKeepalive, type Keepalive, type KeepaliveRound } from "./keepalive.ts";
export { recordReachability, runRound, type RecordOutcome } from "./reachability.ts";
export { toServer } from "./registry.ts";
export { connectionOfRow, settingsOfRow } from "./settings.ts";
export {
  ExecutorError,
  classifyFailure,
  joinRemoteCommand,
  quoteForRemoteShell,
  reasonFor,
} from "./executor.ts";
export type {
  CommandResult,
  Connection,
  Executor,
  ExecutorFailure,
  ExecutorKind,
  RunOptions,
} from "./executor.ts";
export {
  buildSshArgs,
  createSshExecutor,
  DEFAULT_MAX_BUFFER,
  uploadCommand,
} from "./ssh-executor.ts";
// downloadCommand（2026-12-03 T-0089 只增）：取文件的远端命令，假件和测试按它认脚本。
export { downloadCommand } from "./ssh-download.ts";
export type { SshExecutorOptions } from "./ssh-executor.ts";
export { DEFAULT_TUNING, callerScope } from "./shared.ts";
export type {
  Caller,
  CreateServerInput,
  CreateServerResult,
  GroupExists,
  GroupServersResult,
  Invalid,
  RemoveServerResult,
  ServerFacts,
  ServerSettings,
  ServersDeps,
  ServersLog,
  ServersTuning,
  SetSettingsResult,
  ServersContext,
  TuningOverride,
  UpdateServerInput,
  UpdateServerResult,
  VerifyResult,
  Visibility,
} from "./shared.ts";
export { groupServers, servers, serverSettings } from "./schema.ts";
export type {
  NewServer,
  ProbeTarget,
  Reachability,
  ServerRecord,
  ServersRepo,
  SettingsRecord,
  VisibilityScope,
} from "./repo.ts";
export {
  SERVER_CREATED,
  SERVER_DELETED,
  SERVER_REACHABLE,
  SERVER_UNREACHABLE,
  SERVER_UPDATED,
  VISIBILITY_CHANGED,
  payloadSchemas,
} from "./events.ts";
export {
  APP_ROOT_MAX,
  AVATAR_MAX,
  NAME_MAX,
  NOTE_MAX,
  connectionHostAccepted,
  connectionUserAccepted,
} from "./rules.ts";
export { reachabilitySchema, serverSchema, serverSettingsSchema } from "./schemas.ts";
export { createFakeExecutor, FAKE_STDERR, FAKE_STDOUT } from "./testing/fake-executor.ts";
export type {
  FakeCall,
  FakeDownload,
  FakeExecutor,
  FakeExecutorOptions,
  FakeOutcome,
  FakeScriptEntry,
  FakeUpload,
} from "./testing/fake-executor.ts";
