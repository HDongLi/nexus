import { bind, type AnyRouteBinding, type AppEnv } from "@nexus/http-kit";
import type { Context } from "hono";
import {
  createMcpGatewayTokenRoute,
  createProjectMcpServerRoute,
  createProjectSkillRoute,
  deleteProjectMcpServerRoute,
  deleteProjectSkillRoute,
  getProjectMcpCapabilitiesRoute,
  listMcpGatewayTokensRoute,
  revokeMcpGatewayTokenRoute,
  setProjectMcpBindingsRoute,
  updateProjectMcpServerRoute,
  updateProjectSkillRoute,
} from "./routes-projects.ts";
import type { McpGatewayService } from "./service.ts";
import type { Caller } from "./shared.ts";

/**
 * 工程级 11 条路由处理函数装配（2026-12-11 T-0127，从 index.ts 拆出以严守单文件 ≤ 400 行铁律）。
 */

export interface ProjectBindingIo {
  readonly service: McpGatewayService;
  readonly callerOf: (c: Context<AppEnv>) => Caller;
  readonly traceIdOf: (c: Context<AppEnv>) => string;
  readonly guardError: <T>(c: Context<AppEnv>, run: () => Promise<T>) => Promise<T | Response>;
}

export function buildProjectMcpBindings(io: ProjectBindingIo): readonly AnyRouteBinding[] {
  const { service, callerOf, traceIdOf, guardError } = io;
  return [
    bind(getProjectMcpCapabilitiesRoute, async (c) =>
      guardError(c, async () =>
        c.json(
          await service.getProjectCapabilities(callerOf(c), c.req.valid("param").projectId),
          200,
        ),
      ),
    ),
    bind(setProjectMcpBindingsRoute, async (c) =>
      guardError(c, async () =>
        c.json(
          await service.setProjectBindings(
            callerOf(c),
            c.req.valid("param").projectId,
            c.req.valid("json"),
            traceIdOf(c),
          ),
          200,
        ),
      ),
    ),
    bind(createProjectSkillRoute, async (c) =>
      guardError(c, async () =>
        c.json(
          {
            skill: await service.createProjectSkill(
              callerOf(c),
              c.req.valid("param").projectId,
              c.req.valid("json"),
              traceIdOf(c),
            ),
          },
          201,
        ),
      ),
    ),
    bind(updateProjectSkillRoute, async (c) =>
      guardError(c, async () => {
        const { projectId, skillId } = c.req.valid("param");
        return c.json(
          {
            skill: await service.updateProjectSkill(
              callerOf(c),
              projectId,
              skillId,
              c.req.valid("json"),
              traceIdOf(c),
            ),
          },
          200,
        );
      }),
    ),
    bind(deleteProjectSkillRoute, async (c) =>
      guardError(c, async () => {
        const { projectId, skillId } = c.req.valid("param");
        return c.json(
          await service.deleteProjectSkill(callerOf(c), projectId, skillId, traceIdOf(c)),
          200,
        );
      }),
    ),
    bind(createProjectMcpServerRoute, async (c) =>
      guardError(c, async () =>
        c.json(
          {
            server: await service.createProjectMcpServer(
              callerOf(c),
              c.req.valid("param").projectId,
              c.req.valid("json"),
              traceIdOf(c),
            ),
          },
          201,
        ),
      ),
    ),
    bind(updateProjectMcpServerRoute, async (c) =>
      guardError(c, async () => {
        const { projectId, serverId } = c.req.valid("param");
        return c.json(
          {
            server: await service.updateProjectMcpServer(
              callerOf(c),
              projectId,
              serverId,
              c.req.valid("json"),
              traceIdOf(c),
            ),
          },
          200,
        );
      }),
    ),
    bind(deleteProjectMcpServerRoute, async (c) =>
      guardError(c, async () => {
        const { projectId, serverId } = c.req.valid("param");
        return c.json(
          await service.deleteProjectMcpServer(callerOf(c), projectId, serverId, traceIdOf(c)),
          200,
        );
      }),
    ),
    bind(listMcpGatewayTokensRoute, async (c) =>
      guardError(c, async () =>
        c.json(
          { tokens: await service.listTokens(callerOf(c), c.req.valid("param").projectId) },
          200,
        ),
      ),
    ),
    bind(createMcpGatewayTokenRoute, async (c) =>
      guardError(c, async () =>
        c.json(
          await service.createToken(
            callerOf(c),
            c.req.valid("param").projectId,
            c.req.valid("json"),
            traceIdOf(c),
          ),
          201,
        ),
      ),
    ),
    bind(revokeMcpGatewayTokenRoute, async (c) =>
      guardError(c, async () => {
        const { projectId, tokenId } = c.req.valid("param");
        return c.json(
          await service.revokeToken(callerOf(c), projectId, tokenId, traceIdOf(c)),
          200,
        );
      }),
    ),
  ];
}
