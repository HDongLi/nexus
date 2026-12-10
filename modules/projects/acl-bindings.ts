import { bind, fail, requireUser, type AnyRouteBinding, type AppEnv } from "@nexus/http-kit";
import type { Context } from "hono";
import {
  getProjectAccessRoute,
  getProjectAdminsRoute,
  getProjectCollaboratorsRoute,
  listAdministeredProjectsRoute,
  setProjectAccessRoute,
  setProjectAdminsRoute,
  setProjectCollaboratorsRoute,
} from "./acl-routes.ts";
import { projectsErrorCodes } from "./codes.ts";
import type { ProjectsService } from "./service.ts";
import type { Caller } from "./shared.ts";

/**
 * 工程级管理员、Dev 协作者与 Prod 访问控制路由的处理函数绑定（2026-12-10 T-0115，设计 2A §6.1）。
 * 从 index.ts 拆出以守住单文件行数预算；listAdministeredBinding 单独导出以便排在 detailRoute 之前。
 */

export function listAdministeredBinding(service: ProjectsService): AnyRouteBinding {
  return bind(listAdministeredProjectsRoute, async (c) => {
    const projectIds = await service.listAdministeredProjectIds(requireUser(c).id);
    return c.json({ projectIds }, 200);
  });
}

export function projectAclBindings(
  service: ProjectsService,
  caller: (c: Context<AppEnv>) => Caller,
  notFound: (c: Context<AppEnv>) => Response,
): AnyRouteBinding[] {
  const forbidden = (c: Context<AppEnv>, message: string) =>
    fail(c, 403, projectsErrorCodes.forbidden, message);

  return [
    bind(getProjectAdminsRoute, async (c) => {
      const result = await service.getProjectAdmins(caller(c), c.req.valid("param").projectId);
      if (result.kind === "ok") {
        return c.json({ projectId: result.projectId, userIds: result.userIds }, 200);
      }
      if (result.kind === "forbidden") {
        return forbidden(c, "只有系统管理员或本工程管理员能查看管理员名单");
      }
      return notFound(c);
    }),
    bind(setProjectAdminsRoute, async (c) => {
      const result = await service.setProjectAdmins(
        requireUser(c).id,
        c.req.valid("param").projectId,
        c.req.valid("json").userIds,
        c.get("requestId"),
      );
      if (result.kind === "ok") {
        return c.json({ projectId: result.projectId, userIds: result.userIds }, 200);
      }
      if (result.kind === "not_found") return notFound(c);
      if (result.kind === "unknown_user") {
        return fail(c, 400, "invalid_request", "用户编号里有不存在的");
      }
      return fail(c, 400, "invalid_request", "工程至少要保留一名工程管理员且不许重复");
    }),
    bind(getProjectCollaboratorsRoute, async (c) => {
      const result = await service.getProjectCollaborators(
        caller(c),
        c.req.valid("param").projectId,
      );
      if (result.kind === "ok") {
        return c.json(
          {
            projectId: result.projectId,
            adminUserIds: result.adminUserIds,
            editorUserIds: result.editorUserIds,
          },
          200,
        );
      }
      if (result.kind === "forbidden") {
        return forbidden(c, "只有系统管理员或本工程管理员能查看协作者名单");
      }
      return notFound(c);
    }),
    bind(setProjectCollaboratorsRoute, async (c) => {
      const result = await service.setProjectCollaborators(
        caller(c),
        c.req.valid("param").projectId,
        c.req.valid("json").userIds,
        c.get("requestId"),
      );
      if (result.kind === "ok") {
        return c.json(
          {
            projectId: result.projectId,
            adminUserIds: result.adminUserIds,
            editorUserIds: result.editorUserIds,
          },
          200,
        );
      }
      if (result.kind === "forbidden") {
        return forbidden(c, "只有系统管理员或本工程管理员能管理协作者名单");
      }
      if (result.kind === "not_found") return notFound(c);
      if (result.kind === "unknown_user") {
        return fail(c, 400, "invalid_request", "用户编号里有不存在的");
      }
      return fail(c, 400, "invalid_request", "协作者编号不合规则");
    }),
    bind(getProjectAccessRoute, async (c) => {
      const result = await service.getProjectAccess(caller(c), c.req.valid("param").projectId);
      if (result.kind === "ok") {
        return c.json(
          {
            projectId: result.projectId,
            groupIds: result.groupIds,
            userIds: result.userIds,
            availableGroups: result.availableGroups,
          },
          200,
        );
      }
      if (result.kind === "forbidden") {
        return forbidden(c, "只有系统管理员或本工程管理员能查看访问授权");
      }
      return notFound(c);
    }),
    bind(setProjectAccessRoute, async (c) => {
      const result = await service.setProjectAccess(
        caller(c),
        c.req.valid("param").projectId,
        c.req.valid("json"),
        c.get("requestId"),
      );
      if (result.kind === "ok") {
        return c.json(
          { projectId: result.projectId, groupIds: result.groupIds, userIds: result.userIds },
          200,
        );
      }
      if (result.kind === "forbidden") {
        return forbidden(c, "只有系统管理员或本工程管理员能配置访问授权");
      }
      if (result.kind === "not_found") return notFound(c);
      if (result.kind === "unknown_group") {
        return fail(c, 400, "invalid_request", "用户组编号里有不存在的");
      }
      if (result.kind === "unknown_user") {
        return fail(c, 400, "invalid_request", "用户编号里有不存在的");
      }
      return fail(c, 400, "invalid_request", "访问授权参数不合规则");
    }),
  ];
}
