import { bind, requireUser, type AnyRouteBinding, type AppEnv } from "@nexus/http-kit";
import type { Context } from "hono";
import {
  getInspectionStatusRoute,
  runInspectionSelftestRoute,
  updateInspectionConfigRoute,
} from "./routes.ts";
import { createInspectionService, type InspectionService } from "./service.ts";
import type { InspectionDeps } from "./shared.ts";

/**
 * 本模块唯一出口（任务书 §5.3；设计 12「文件怎么分」的 index.ts，2026-12-03 T-0095）。别的模块和应用只准 import 这一个文件，
 * 依赖方向检查会拦下伸进来的手。处理函数只做三件事：解析入参、调用用例、把结果交回去。
 * 三条路由都是 admin：访问闸拦在处理函数之前（403），这里不再判一次。
 *
 * 依赖只有一个方向：安检到会话（取规则层、调「给会话追加系统条目」的用例）、安检到事件日志；会话模块和队列模块不 import 本模块——
 * 它们照旧只认构造参数 `inspect`，由组合根把 `inspect` 接给两边（规格 IN-08）。
 */

/** 模块交给应用挂载的东西：绑好处理函数的路由、用例、交给会话和队列的检查件。 */
export interface InspectionModule {
  bindings: readonly AnyRouteBinding[];
  service: InspectionService;
  /** 检查件：闸包着规则层。组合根把它同时接给会话模块和队列模块（规格 Q-09「同一件」）。 */
  inspect: ReturnType<typeof createInspectionService>["inspect"];
}

/** 本模块唯一出口。依赖全部由创建函数传进来，模块不自己去拿。 */
export function createInspectionModule(input: InspectionDeps): InspectionModule {
  const { service, inspect } = createInspectionService(input);
  const actorId = (c: Context<AppEnv>): string => requireUser(c).id;
  const traceId = (c: Context<AppEnv>): string => c.get("requestId");
  return {
    service,
    inspect,
    bindings: [
      bind(getInspectionStatusRoute, async (c) => c.json({ status: await service.status() }, 200)),
      bind(updateInspectionConfigRoute, async (c) =>
        c.json(
          { config: await service.updateConfig(actorId(c), c.req.valid("json"), traceId(c)) },
          200,
        ),
      ),
      bind(runInspectionSelftestRoute, async (c) =>
        c.json({ selftest: await service.selftest(actorId(c), traceId(c)) }, 200),
      ),
    ],
  };
}

// ---- 出口：组合根、测试、端到端的小抄要用的 ----

export { inspectionContract } from "./routes.ts";
export { createInspectionRepo } from "./repo.ts";
export type { ConfigColumns, InspectionRepo } from "./repo.ts";
export { inspectionConfig } from "./schema.ts";
export type { ConfigRow, NewConfigRow } from "./schema.ts";
export {
  CONFIG_UPDATED,
  INSPECTION_EVENT_NAMES,
  MODEL_FLAGGED,
  MODEL_UNANSWERED,
  SELFTEST_RUN,
  payloadSchemas,
  unansweredReasons,
} from "./events.ts";
export type {
  ConfigChanges,
  ConfigUpdatedPayload,
  ModelFlaggedPayload,
  ModelUnansweredPayload,
  SelftestRunPayload,
  UnansweredReason,
} from "./events.ts";
export { DEFAULT_CONFIG, TRIGGER_WORDS, changesOf, flaggedNotice, hasTrigger } from "./rules.ts";
export type { ConfigValues, RecentSource } from "./rules.ts";
export { DEFAULT_TUNING } from "./shared.ts";
export type {
  InspectionDeps,
  InspectionLog,
  InspectionTuning,
  ResolvedInspectionDeps,
} from "./shared.ts";
export {
  LIMITS,
  inspectionConfigSchema,
  inspectionRecordSchema,
  inspectionStatusSchema,
  selftestSchema,
  updateInspectionConfigRequest,
} from "./schemas.ts";
export type {
  ConfigPatch,
  InspectionConfigShape,
  InspectionRecordShape,
  InspectionStatusShape,
  SelftestShape,
  SelftestSampleShape,
} from "./schemas.ts";
// 出站客户端那一个函数给子进程里的集成测试用（验「不读任何代理设置」要在设了 Node 环境代理开关的子进程里打）。
export { OutboundError, requestJson } from "./outbound.ts";
export type { JsonReply, JsonRequest, OutboundErrorKind } from "./outbound.ts";
export { ASK_SYSTEM_PROMPT, askRequestBody } from "./model-client.ts";
export { startFakeModelLayer } from "./testing/fake-model-layer.ts";
export type {
  FakeBehavior,
  FakeModelLayer,
  FakeModelOptions,
  FakeRequest,
} from "./testing/fake-model-layer.ts";
