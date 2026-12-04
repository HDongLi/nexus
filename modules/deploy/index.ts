import { bind, fail, requireUser, type AnyRouteBinding, type AppEnv } from "@nexus/http-kit";
import type { Context } from "hono";
import { deployErrorCodes } from "./codes.ts";
import { createProber, type Prober } from "./prober.ts";
import type { BindingRow } from "./repo.ts";
import { codeOfReason, type ReleaseHooks, type StartResult } from "./release.ts";
import {
  createBindingRoute,
  deleteBindingRoute,
  disableBindingRoute,
  enableBindingRoute,
  getReleaseRoute,
  listBindingsRoute,
  listReleasesRoute,
  preflightRoute,
  releaseLogRoute,
  rollbackRoute,
  startReleaseRoute,
  updateBindingRoute,
} from "./routes.ts";
import { createRunner, type Runner } from "./runner.ts";
import { toBinding, toRelease, type UpdateBindingResult } from "./bindings.ts";
import { createDeployService, type DeployService } from "./service.ts";
import { createDeployContext, resolveDeployDeps, type Caller, type DeployDeps } from "./shared.ts";
import { runRelease } from "./steps.ts";

/** 模块交给应用挂载的东西：绑好处理函数的路由、用例、在途发布的登记表、探测。 */
export interface DeployModule {
  bindings: readonly AnyRouteBinding[];
  service: DeployService;
  runner: Runner;
  prober: Prober;
}

/** 看不见和不存在的回应逐字相同，所以两者走同一句话、同一个码（规格 RL-05）。 */
const BINDING_NOT_FOUND = "没有这条绑定";
const RELEASE_NOT_FOUND = "没有这条发布记录";
const IN_FLIGHT_MESSAGE = "这条绑定上有一次发布在跑，等它收场再移除";
const INVALID_BINDING_MESSAGE = "工程或服务器不存在";

const callerOf = (c: Context<AppEnv>): Caller => ({
  ...requireUser(c),
  groupIds: c.get("groupIds") ?? [],
});
const traceId = (c: Context<AppEnv>): string => c.get("requestId");
const bindingJson = (c: Context<AppEnv>, binding: BindingRow, status: 200 | 201) =>
  c.json({ binding: toBinding(binding) }, status);
const updated = (c: Context<AppEnv>, result: UpdateBindingResult) =>
  result.kind === "not_found"
    ? fail(c, 404, "not_found", BINDING_NOT_FOUND)
    : bindingJson(c, result.binding, 200);

/** 发起和回退的结局：undefined 是看不见或不存在；预检没过按原因回 409 或 422，什么都不落。 */
function launched(c: Context<AppEnv>, result: StartResult | undefined): Response {
  if (result === undefined) return fail(c, 404, "not_found", BINDING_NOT_FOUND);
  if (result.kind === "rejected") {
    const declaration =
      result.reason === "declaration_missing" || result.reason === "declaration_invalid";
    return fail(c, declaration ? 422 : 409, codeOfReason[result.reason], result.message);
  }
  return c.json({ release: toRelease(result.release) }, 202);
}

/**
 * 本模块唯一出口（任务书 §5.3）。别的模块和应用只准 import 这一个文件，依赖方向检查会拦下伸进来的手。
 * 处理函数只做三件事：解析入参、调用用例、把结果交回去。
 * 在途发布的登记表和探测在构造模块时建（设计 06b「发布在平台进程里怎么跑」「探测与待发布」）。
 */
export function createDeployModule(deps: DeployDeps): DeployModule {
  const resolved = resolveDeployDeps(deps);
  const ctx = createDeployContext(resolved);
  const runner = createRunner({
    run: (release, control) => runRelease(ctx, release, control),
    timers: resolved.timers,
    totalMs: resolved.tuning.totalMs,
    shutdownWaitMs: resolved.tuning.shutdownWaitMs,
    log: resolved.log,
  });
  // 发起的事务提交之后才起状态机（先落库再动手，A-28）：release 是发起那个事务落下的那行。
  const hooks: ReleaseHooks = { start: (release) => runner.start(release) };
  const prober = createProber(ctx, hooks);
  const service = createDeployService(ctx, { runner, prober, hooks });

  return {
    service,
    runner,
    prober,
    bindings: [
      bind(listBindingsRoute, async (c) => {
        const bindings = await service.listBindings(callerOf(c), c.req.valid("query"));
        return c.json({ bindings }, 200);
      }),
      bind(createBindingRoute, async (c) => {
        const result = await service.createBinding(callerOf(c), c.req.valid("json"), traceId(c));
        if (result.kind === "invalid")
          return fail(c, 400, "invalid_request", INVALID_BINDING_MESSAGE);
        return bindingJson(c, result.binding, result.kind === "created" ? 201 : 200);
      }),
      bind(updateBindingRoute, async (c) =>
        updated(
          c,
          await service.setAutoRelease(
            callerOf(c),
            c.req.valid("param").bindingId,
            c.req.valid("json").autoRelease,
            traceId(c),
          ),
        ),
      ),
      bind(disableBindingRoute, async (c) =>
        updated(
          c,
          await service.setEnabled(callerOf(c), c.req.valid("param").bindingId, false, traceId(c)),
        ),
      ),
      bind(enableBindingRoute, async (c) =>
        updated(
          c,
          await service.setEnabled(callerOf(c), c.req.valid("param").bindingId, true, traceId(c)),
        ),
      ),
      bind(deleteBindingRoute, async (c) => {
        const result = await service.removeBinding(
          callerOf(c),
          c.req.valid("param").bindingId,
          traceId(c),
        );
        if (result.kind === "in_flight") {
          return fail(c, 409, deployErrorCodes.releaseInFlight, IN_FLIGHT_MESSAGE);
        }
        return result.kind === "not_found"
          ? fail(c, 404, "not_found", BINDING_NOT_FOUND)
          : c.json({ ok: true }, 200);
      }),
      bind(preflightRoute, async (c) => {
        const preflight = await service.preflight(
          callerOf(c),
          c.req.valid("param").bindingId,
          c.req.valid("query").mode ?? "release",
          traceId(c),
        );
        return preflight === undefined
          ? fail(c, 404, "not_found", BINDING_NOT_FOUND)
          : c.json({ preflight }, 200);
      }),
      bind(startReleaseRoute, async (c) =>
        launched(
          c,
          await service.startRelease(callerOf(c), c.req.valid("param").bindingId, traceId(c)),
        ),
      ),
      bind(rollbackRoute, async (c) =>
        launched(
          c,
          await service.rollback(callerOf(c), c.req.valid("param").bindingId, traceId(c)),
        ),
      ),
      bind(listReleasesRoute, async (c) => {
        const page = await service.listReleases(callerOf(c), c.req.valid("query"));
        if ("kind" in page)
          return fail(c, 400, "invalid_request", "请求参数不合法", { field: "cursor" });
        return c.json(page, 200);
      }),
      bind(getReleaseRoute, async (c) => {
        const release = await service.getRelease(callerOf(c), c.req.valid("param").releaseId);
        return release === undefined
          ? fail(c, 404, "not_found", RELEASE_NOT_FOUND)
          : c.json({ release }, 200);
      }),
      bind(releaseLogRoute, async (c) => {
        const page = await service.readLog(
          callerOf(c),
          c.req.valid("param").releaseId,
          c.req.valid("query").after ?? 0,
        );
        return page === undefined
          ? fail(c, 404, "not_found", RELEASE_NOT_FOUND)
          : c.json(page, 200);
      }),
    ],
  };
}

// ---- 出口：组合根、测试、端到端的小抄要用的 ----

export { deployContract } from "./routes.ts";
export { deployErrorCodes } from "./codes.ts";
export { createDeployRepo } from "./repo.ts";
export type { BindingRow, DeployedTarget, DeployRepo, LogRow, ReleaseRow } from "./repo.ts";
export { createDeployService } from "./service.ts";
export { toRelease } from "./bindings.ts";
export type { DeployService, LogPage, ReleaseDetailShape, ReleasePage, ReleaseShape } from "./service.ts";
// 2026-12-04 T-0097（设计 13「模块边界」，只增）：接口上一条绑定的形状；远端数据根目录的拼法与名字
// （应用根目录和工程编号的式子只写一处——取码、服务单元、数据地图三处都从它拿）。
export type { BindingShape } from "./bindings.ts";
export { DATA_DIR_NAME, dataRootOf, projectDirOf } from "./remote.ts";
export { DEFAULT_TUNING, LIMITS } from "./shared.ts";
export type { Caller, DeployDeps, DeployLog, DeployTuning } from "./shared.ts";
export { deployBindings, deployReleaseLogs, deployReleases } from "./schema.ts";
// 2026-12-04 T-0097（设计 13「模块边界」，只增）：接口上一条绑定的形状；权威库的挑法（纯函数，给单元测试和数据地图对照）；
// 远端工程目录、数据根目录的拼法（应用根目录和工程编号的式子只写一处——取码、服务单元、数据地图三处都从它拿）。
export type { BindingShape } from "./bindings.ts";
export { deployedTargetOf } from "./authority.ts";
export { DATA_DIR_NAME, dataRootOf, projectDirOf } from "./remote.ts";
export {
  AUTO_BLOCKED,
  BINDING_CREATED,
  BINDING_DELETED,
  BINDING_DOWN,
  BINDING_UPDATED,
  BINDING_UP,
  RELEASE_FAILED,
  RELEASE_INTERRUPTED,
  RELEASE_STARTED,
  RELEASE_SUCCEEDED,
  STEPS,
  STEP_STATUSES,
} from "./events.ts";
export type { StepName, StepStatus } from "./events.ts";
export { DECLARATION_FILE, DEFAULT_HEALTH_PATH } from "./declaration.ts";
export { renderUnit, digestOf } from "./unit.ts";
export {
  createFakeFiles,
  localOf,
  listDir,
  probeFakeFiles,
  probeSymlink,
} from "./testing/fake-files.ts";
export type { FakeFiles, FakeFilesCapability } from "./testing/fake-files.ts";
// PROBE_PRELUDE 是探健康的两支共用的探测函数：导出给集成测试，拿它对着真服务跑（2026-11-30 真机实弹后加）。
export {
  PROBE_PRELUDE,
  SCRIPTS,
  remoteCommand,
  remotePaths,
  scriptOf,
  unitNameOf,
} from "./remote.ts";
export {
  failureKindSchema,
  healthSchema,
  preflightReasons,
  releaseStatusSchema,
  triggerSchema,
} from "./schemas.ts";
export type { FailureKind, Health, PreflightReason, ReleaseStatus, Trigger } from "./schemas.ts";
export type { Runner } from "./runner.ts";
export type { Prober } from "./prober.ts";
export type { ReleaseHooks, StartResult } from "./release.ts";
export type { PreflightMode, PreflightView } from "./preflight.ts";
export { createFakeServerExecutor } from "./testing/fake-server.ts";
export type {
  FakeDeployCall,
  FakeHost,
  FakeOutcome,
  FakeScriptEntry,
  FakeServerExecutor,
  FakeServerState,
  FakeServerUpload,
} from "./testing/fake-server.ts";
