import { bind, fail, requireUser, type AnyRouteBinding, type AppEnv } from "@nexus/http-kit";
import type { Context } from "hono";
import { portalErrorCodes } from "./codes.ts";
import {
  listPortalAppsRoute,
  listProdAdminAppsRoute,
  resetPortalAppEntryRoute,
  upsertPortalAppEntryRoute,
} from "./routes.ts";
import { createPortalService, type PortalService } from "./service.ts";
import { createPortalContext, resolvePortalDeps, type Caller, type PortalDeps } from "./shared.ts";

/** 模块交给应用挂载的东西：四条绑好处理函数的路由与用例门面。 */
export interface PortalModule {
  bindings: readonly AnyRouteBinding[];
  service: PortalService;
}

const PROJECT_NOT_FOUND = "没有这个工程";
const SUBPATH_TAKEN_MESSAGE = "这个子路径已经被其他工程占用了，换一个";
const SUBPATH_RESERVED_MESSAGE = "子路径首段是平台保留前缀，不能使用";
const INSECURE_ENTRY_URL_MESSAGE =
  "外部链接必须使用 https://（仅 localhost、回环与 .local/.internal 允许 http://）";

const callerOf = (c: Context<AppEnv>): Caller => ({
  ...requireUser(c),
  groupIds: c.get("groupIds") ?? [],
});
const traceId = (c: Context<AppEnv>): string => c.get("requestId");

/**
 * 门户模块唯一出口（铁律 3，2026-12-06 W2-P2-BE）。
 * 别的模块和应用只准从这里导入；处理函数只做解析入参、调用例、翻译回应。
 */
export function createPortalModule(deps: PortalDeps): PortalModule {
  const resolved = resolvePortalDeps(deps);
  const ctx = createPortalContext(resolved);
  const service = createPortalService(ctx);

  return {
    service,
    bindings: [
      bind(listPortalAppsRoute, async (c) => {
        const apps = await service.listUserApps(callerOf(c));
        return c.json({ apps }, 200);
      }),
      bind(listProdAdminAppsRoute, async (c) => {
        const result = await service.listAdminApps(callerOf(c));
        if (result.kind === "forbidden") {
          return fail(c, 403, "auth_forbidden", "需要管理员或工程管理员权限");
        }
        return c.json({ apps: result.apps }, 200);
      }),
      bind(upsertPortalAppEntryRoute, async (c) => {
        const result = await service.upsertEntry(
          callerOf(c),
          c.req.valid("param").projectId,
          c.req.valid("json"),
          traceId(c),
        );
        if (result.kind === "ok") {
          return c.json({ entry: result.entry, resolvedEntryUrl: result.resolvedEntryUrl }, 200);
        }
        if (result.kind === "forbidden") {
          return fail(c, 403, "auth_forbidden", "只有系统管理员或本工程管理员可以管理应用入口");
        }
        if (result.kind === "not_found") {
          return fail(c, 404, "not_found", PROJECT_NOT_FOUND);
        }
        if (result.kind === "subpath_taken") {
          return fail(c, 409, portalErrorCodes.subpathTaken, SUBPATH_TAKEN_MESSAGE);
        }
        if (result.kind === "subpath_reserved") {
          return fail(c, 400, portalErrorCodes.subpathReserved, SUBPATH_RESERVED_MESSAGE, {
            field: "subpath",
            segment: result.segment,
          });
        }
        if (result.kind === "insecure_entry_url") {
          return fail(c, 400, portalErrorCodes.insecureEntryUrl, INSECURE_ENTRY_URL_MESSAGE, {
            field: "externalUrl",
          });
        }
        return fail(c, 400, "invalid_request", result.message, { field: result.field });
      }),
      bind(resetPortalAppEntryRoute, async (c) => {
        const result = await service.resetEntry(
          callerOf(c),
          c.req.valid("param").projectId,
          traceId(c),
        );
        if (result.kind === "forbidden") {
          return fail(c, 403, "auth_forbidden", "只有系统管理员或本工程管理员可以管理应用入口");
        }
        if (result.kind === "not_found") {
          return fail(c, 404, "not_found", PROJECT_NOT_FOUND);
        }
        return c.json({ ok: true }, 200);
      }),
    ],
  };
}

// ---- 公开出口 ----

export { portalContract } from "./routes.ts";
export { portalErrorCodes, type PortalErrorCode } from "./codes.ts";
export {
  PORTAL_ENTRY_UPDATED,
  payloadSchemas,
  portalEntryUpdatedPayload,
  type PortalEntryUpdatedPayload,
} from "./events.ts";
export {
  ALLOWED_ICONS,
  LIMITS,
  RESERVED_SUBPATHS,
  SUBPATH_PATTERN,
  codepoints,
  compareAdminApps,
  compareUserApps,
  effectiveSubpathOf,
  isAllowedIcon,
  isInsecureExternalUrl,
  isLocalOrPrivateSuffixHost,
  isReservedSubpath,
  resolveEntryUrl,
  sameEntryConfig,
  validateCategory,
  validateEntryConfig,
  validateExternalUrl,
  validateSubpath,
  zeroGroupWarningOf,
  type CategoryValidation,
  type EntryConfigLike,
  type EntryMode,
  type EntryValidation,
  type ExternalUrlValidation,
  type SubpathValidation,
} from "./rules.ts";
export {
  appEntryConfigSchema,
  authoritySnapshotSchema,
  entryModeSchema,
  portalAppSchema,
  portalAppsResponseSchema,
  prodAdminAppSchema,
  prodAdminAppsResponseSchema,
  projectIdParamSchema,
  resetEntryResponseSchema,
  upsertAppEntryInputSchema,
  upsertEntryResponseSchema,
  type AppEntryConfig,
  type AuthoritySnapshot,
  type PortalApp,
  type ProdAdminApp,
  type UpsertAppEntryInput,
} from "./schemas.ts";
export { portalAppEntries, type NewPortalEntry, type PortalEntryRow } from "./schema.ts";
export { createPortalRepo, type PortalRepo } from "./repo.ts";
export { createPortalService, type PortalService } from "./service.ts";
export {
  DEFAULT_ENTRY,
  toAppEntryConfig,
  type Caller,
  type ListAdminAppsResult,
  type PortalDeployPort,
  type PortalDeps,
  type PortalProject,
  type PortalProjectsPort,
  type PortalServersPort,
  type ResetEntryResult,
  type UpsertEntryResult,
} from "./shared.ts";
