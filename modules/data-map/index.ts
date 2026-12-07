import { bind, fail, requireUser, type AnyRouteBinding, type AppEnv } from "@nexus/http-kit";
import type { Context } from "hono";
import type { Keepalive } from "@nexus/servers";
import { getDataMapRoute, refreshDataMapRoute } from "./routes.ts";
import { createRounds, type Rounds } from "./rounds.ts";
import { createDataService, type DataMapService } from "./service.ts";
import {
  createDataMapContext,
  resolveDataMapDeps,
  type Caller,
  type DataMapDeps,
} from "./shared.ts";

/** 模块交给应用挂载的东西：绑好处理函数的路由、用例、两个定时轮（测试直接驱动它们、看状态）。 */
export interface DataMapModule {
  bindings: readonly AnyRouteBinding[];
  service: DataMapService;
  /** 测量轮、审计轮的定时器骨架（接口同发布模块的探测）。 */
  measure: Keepalive;
  audit: Keepalive;
}

/** 看不见和不存在的回应逐字相同，所以两者走同一句话、同一个码（规格 DM-05）。 */
const PROJECT_NOT_FOUND = "没有这个工程";

const callerOf = (c: Context<AppEnv>): Caller => ({
  ...requireUser(c),
  groupIds: c.get("groupIds") ?? [],
});

/**
 * 本模块唯一出口（任务书 §5.3）。别的模块和应用只准 import 这一个文件，依赖方向检查会拦下伸进来的手。
 * 处理函数只做三件事：解析入参、调用用例、把结果交回去。
 * 两个定时轮在构造模块时建（设计 13「两个定时轮」）；启动后看一眼要不要约第一轮是 service.start()。
 */
export function createDataMapModule(deps: DataMapDeps): DataMapModule {
  const resolved = resolveDataMapDeps(deps);
  const ctx = createDataMapContext(resolved);
  const rounds: Rounds = createRounds(ctx);
  const service = createDataService(ctx, rounds);
  return {
    service,
    measure: rounds.measure,
    audit: rounds.audit,
    bindings: [
      bind(getDataMapRoute, async (c) => {
        const map = await service.read(callerOf(c), c.req.valid("query").projectId);
        return "kind" in map ? fail(c, 404, "not_found", PROJECT_NOT_FOUND) : c.json(map, 200);
      }),
      bind(refreshDataMapRoute, async (c) => {
        // 不等结果：让下一轮立刻开始就回 202（规格 DM-36）；结果照旧从读接口来。
        void service.refresh();
        return c.json({ ok: true }, 202);
      }),
    ],
  };
}

// ---- 出口：组合根、测试、端到端的小抄要用的 ----

export { dataMapContract } from "./routes.ts";
export { DEFAULT_TUNING } from "./shared.ts";
export { LIMITS } from "./schemas.ts";
export type { DataMapService } from "./service.ts";
export type {
  BackupSource,
  Caller,
  DataMapDeps,
  DataMapLog,
  DataMapTuning,
  DeployedTarget,
  ResolvedDataMapDeps,
  Round,
  VisibleProject,
} from "./shared.ts";
export { createDataMapRepo } from "./repo.ts";
export type { AuditWrite, DataMapRepo, LocationWrite } from "./repo.ts";
export { dataMapLocations, dataMapRounds } from "./schema.ts";
export type { LocationRow, NewLocation } from "./schema.ts";
export { authorityOf } from "./read.ts";
export type { ReadResult } from "./read.ts";
export {
  DATA_DECLARATION_FILE,
  DEFAULT_PATHS_MAX,
  validateDataDeclaration,
} from "./declaration.ts";
export type { ReadDataDeclaration, ValidDataDeclaration } from "./declaration.ts";
export {
  AUDIT_CAP_MULTIPLIER,
  AUDIT_SCRIPT,
  AUDIT_WHITELIST,
  DATA_DIR_NAME,
  LIST_SEPARATOR,
  MEASURE_SCRIPT,
  SCRIPT_ARG0,
  dataRootOf,
  remoteCommand,
  scriptOf,
} from "./remote.ts";
export { auditOf, parseAuditOutput } from "./audit.ts";
export type { AuditLine } from "./audit.ts";
export { parseMeasureLine, parseMeasureOutput, toDataStates } from "./measure.ts";
export type { MeasureLine } from "./measure.ts";
export { DATABASE_SUFFIXES, looksLikeDatabase } from "./schemas.ts";
export {
  authoritySchema,
  auditSchema,
  backupSummarySchema,
  dataMapSchema,
  dataPathSchema,
  dataStateSchema,
  declarationSchema,
  declarationSourceSchema,
  locationSchema,
  projectDataSchema,
  sidecarSchema,
} from "./schemas.ts";
export type {
  AuditFinding,
  AuditShape,
  AuthorityShape,
  BackupSummary,
  DataMapShape,
  DataPath,
  DataStateShape,
  DeclarationShape,
  DeclarationSource,
  LocationShape,
  ProjectDataShape,
  SidecarsShape,
  SidecarShape,
} from "./schemas.ts";
export { createFakeDataServer } from "./testing/fake-data-server.ts";
export type {
  FakeDataCall,
  FakeDataEntry,
  FakeDataLocation,
  FakeDataOutcomeKind,
  FakeDataPath,
  FakeDataServer,
  FakeDataTop,
  FakeDataWorldFile,
} from "./testing/fake-data-server.ts";
