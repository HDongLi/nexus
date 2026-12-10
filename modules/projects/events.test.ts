import { eventEnvelope, eventName } from "@nexus/contracts";
import { describe, expect, it } from "vitest";
import { DELETE_BLOCKERS, projectsErrorCodes } from "./codes.ts";
import {
  GIT_PUSHED,
  PROJECT_ACCESS_CHANGED,
  PROJECT_ADMINS_CHANGED,
  PROJECT_COLLABORATORS_CHANGED,
  PROJECT_CREATED,
  PROJECT_DELETED,
  PROJECT_UPDATED,
  gitPushedPayload,
  projectAccessChangedPayload,
  projectAdminsChangedPayload,
  projectCollaboratorsChangedPayload,
  projectCreatedPayload,
  projectDeletedPayload,
  projectUpdatedPayload,
} from "./events.ts";
import { deleteBlockerSchema, projectsContract } from "./routes.ts";

const ID = "30000000-0000-4000-8000-000000000001";
const ACTOR = "10000000-0000-4000-8000-000000000001";

describe("事件名（规格 P-36、事件表）", () => {
  it("工程事件名和规格的事件表逐字一致，都过契约的事件名正则", () => {
    const names = [
      PROJECT_CREATED,
      PROJECT_UPDATED,
      PROJECT_DELETED,
      GIT_PUSHED,
      PROJECT_ADMINS_CHANGED,
      PROJECT_COLLABORATORS_CHANGED,
      PROJECT_ACCESS_CHANGED,
    ];
    expect(names).toEqual([
      "projects.project.created",
      "projects.project.updated",
      "projects.project.deleted",
      "projects.git.pushed",
      "projects.admins.changed",
      "projects.collaborators.changed",
      "projects.access.changed",
    ]);
    for (const name of names) {
      expect(eventName.safeParse(name).success, name).toBe(true);
      // 进得了信封：subject 是工程编号，source 是模块名
      expect(
        eventEnvelope.safeParse({
          type: name,
          source: "projects",
          subject: ID,
          payload: {},
          occurredAt: "2026-11-27T00:00:00.000Z",
          traceId: "trace-1",
        }).success,
        name,
      ).toBe(true);
    }
  });
});

describe("事件的 payload（规格 P-34、P-35、P-44）", () => {
  it("建成：键恰好是 projectId、slug、actorId，都是编号或短名", () => {
    const payload = { projectId: ID, slug: "alpha", actorId: ACTOR };
    expect(projectCreatedPayload.safeParse(payload).success).toBe(true);
    // 多一个键、少一个键、值不是编号或短名，都过不了
    expect(projectCreatedPayload.safeParse({ ...payload, root: "/srv/projects" }).success).toBe(
      false,
    );
    expect(projectCreatedPayload.safeParse({ projectId: ID, slug: "alpha" }).success).toBe(false);
    expect(projectCreatedPayload.safeParse({ ...payload, slug: "Alpha" }).success).toBe(false);
    expect(projectCreatedPayload.safeParse({ ...payload, actorId: "alice" }).success).toBe(false);
  });

  it("删掉了：键和「建成」同样三个，多一个、少一个都过不了", () => {
    const payload = { projectId: ID, slug: "alpha", actorId: ACTOR };
    expect(projectDeletedPayload.safeParse(payload).success).toBe(true);
    expect(projectDeletedPayload.safeParse({ ...payload, root: "/srv/projects" }).success).toBe(
      false,
    );
    expect(projectDeletedPayload.safeParse({ projectId: ID, slug: "alpha" }).success).toBe(false);
  });

  it("改了：多一个 changes，只列真变了的键，每个键带 from 和 to", () => {
    const base = { projectId: ID, slug: "alpha", actorId: ACTOR };
    const onlyName = { displayName: { from: "", to: "甲" } };
    const both = { ...onlyName, avatar: { from: "A", to: "" } };
    expect(projectUpdatedPayload.safeParse({ ...base, changes: onlyName }).success).toBe(true);
    expect(projectUpdatedPayload.safeParse({ ...base, changes: both }).success).toBe(true);
    // 一个改动都没有、改动里多一个键、缺 to：都过不了
    expect(projectUpdatedPayload.safeParse({ ...base, changes: {} }).success).toBe(false);
    expect(
      projectUpdatedPayload.safeParse({
        ...base,
        changes: { slug: { from: "a", to: "b" } },
      }).success,
    ).toBe(false);
    expect(
      projectUpdatedPayload.safeParse({ ...base, changes: { displayName: { from: "" } } }).success,
    ).toBe(false);
  });

  it("推送（规格 GA-21 的事件表、勘误）：projectId、slug、actorId、tokenId 必有；applied、rejected 同有同无", () => {
    const base = { projectId: ID, slug: "alpha", actorId: ACTOR, tokenId: ACTOR };
    const target = { ref: "refs/heads/main", before: "a".repeat(40), after: "b".repeat(40) };
    expect(gitPushedPayload.safeParse(base).success).toBe(true);
    expect(gitPushedPayload.safeParse({ ...base, applied: [target], rejected: [] }).success).toBe(
      true,
    );
    expect(
      gitPushedPayload.safeParse({
        ...base,
        applied: [],
        rejected: [target, { ...target, ref: "refs/heads/x", after: "0".repeat(40) }],
      }).success,
    ).toBe(true);
    // 只带其中一个不过；提交号不是四十位十六进制不过；多一个键（服务器路径、令牌）不过
    expect(gitPushedPayload.safeParse({ ...base, applied: [target] }).success).toBe(false);
    expect(gitPushedPayload.safeParse({ ...base, rejected: [target] }).success).toBe(false);
    expect(
      gitPushedPayload.safeParse({ ...base, applied: [{ ...target, after: "abc" }], rejected: [] })
        .success,
    ).toBe(false);
    expect(
      gitPushedPayload.safeParse({ ...base, applied: [], rejected: [], root: "/srv" }).success,
    ).toBe(false);
    expect(gitPushedPayload.safeParse({ ...base, secret: "nexus_x" }).success).toBe(false);
  });

  it("两级管理员与访问控制三类事件 payload 严格校验（设计 2A §6.2）", () => {
    const admins = {
      projectId: ID,
      actorId: ACTOR,
      addedUserIds: [ACTOR],
      removedUserIds: [],
      userIds: [ACTOR],
    };
    expect(projectAdminsChangedPayload.safeParse(admins).success).toBe(true);
    expect(projectAdminsChangedPayload.safeParse({ ...admins, extra: 1 }).success).toBe(false);
    expect(projectCollaboratorsChangedPayload.safeParse(admins).success).toBe(true);
    expect(projectCollaboratorsChangedPayload.safeParse({ projectId: ID }).success).toBe(false);

    const access = {
      projectId: ID,
      actorId: ACTOR,
      groupIds: [ID],
      userIds: [ACTOR],
      addedGroupIds: [ID],
      removedGroupIds: [],
      addedUserIds: [ACTOR],
      removedUserIds: [],
    };
    expect(projectAccessChangedPayload.safeParse(access).success).toBe(true);
    expect(projectAccessChangedPayload.safeParse({ ...access, root: "/srv" }).success).toBe(false);
  });
});

describe("失败码（规格 P-04、P-41，加 GA-16 的一个）", () => {
  it("对外的那张表恰好是规格的五个码，一个不多一个不少", () => {
    // 五个码各自由哪条真路由打出来，在 apps/api 的 projects-*.integration.test.ts、git-*.integration.test.ts 里逐个走了一遍
    expect(Object.values(projectsErrorCodes).sort()).toEqual([
      "projects_creation_failed",
      "projects_delete_blocked",
      "projects_forbidden",
      "projects_git_body_too_large",
      "projects_slug_taken",
    ]);
  });

  it("挡着的五种情形：次序照规格 P-41，契约里的枚举和它是同一份", () => {
    expect(DELETE_BLOCKERS).toEqual([
      "session_running",
      "sandbox_active",
      "task_open",
      "binding_enabled",
      "release_in_flight",
    ]);
    expect(deleteBlockerSchema.options).toEqual([...DELETE_BLOCKERS]);
    for (const reason of DELETE_BLOCKERS) {
      expect(deleteBlockerSchema.safeParse(reason).success, reason).toBe(true);
    }
    expect(deleteBlockerSchema.safeParse("unknown_reason").success).toBe(false);
  });
});

describe("路由声明（规格 P-01，加人员规格 G-01 的两条与设计 2A 的七条）", () => {
  const declared = projectsContract.routes;

  it("访问级别、方法、路径与静态路径先于参数路径的顺序一致", () => {
    expect(
      declared.map((item) => [item.access, item.route.method.toUpperCase(), item.route.path]),
    ).toEqual([
      ["user", "GET", "/api/v1/projects"],
      ["user", "POST", "/api/v1/projects"],
      ["user", "GET", "/api/v1/projects/administered"],
      ["user", "GET", "/api/v1/projects/{projectId}"],
      ["user", "PATCH", "/api/v1/projects/{projectId}"],
      ["user", "DELETE", "/api/v1/projects/{projectId}"],
      ["user", "GET", "/api/v1/projects/{projectId}/admins"],
      ["admin", "PUT", "/api/v1/projects/{projectId}/admins"],
      ["user", "GET", "/api/v1/projects/{projectId}/collaborators"],
      ["user", "PUT", "/api/v1/projects/{projectId}/collaborators"],
      ["user", "GET", "/api/v1/projects/{projectId}/access"],
      ["user", "PUT", "/api/v1/projects/{projectId}/access"],
      ["admin", "GET", "/api/v1/groups/{groupId}/projects"],
      ["admin", "PUT", "/api/v1/groups/{groupId}/projects"],
    ]);
    expect(projectsContract.name).toBe("projects");
  });

  // 声明的类型是多种形状的并集：取 request 之前先问有没有
  const requestOf = (item: (typeof declared)[number]) =>
    "request" in item.route ? item.route.request : undefined;
  const paramNames = (item: (typeof declared)[number]): string[] => {
    const request = requestOf(item);
    const params = request && "params" in request ? request.params : undefined;
    return Object.keys((params as { shape?: object } | undefined)?.shape ?? {});
  };
  const bodyOf = (item: (typeof declared)[number]): { required?: boolean } | undefined => {
    const request = requestOf(item);
    return request && "body" in request ? request.body : undefined;
  };

  it("工程路径的参数名都是 projectId，组路径的都是 groupId；收请求体的都必填", () => {
    expect(declared.map((item) => paramNames(item))).toEqual([
      [],
      [],
      [],
      ["projectId"],
      ["projectId"],
      ["projectId"],
      ["projectId"],
      ["projectId"],
      ["projectId"],
      ["projectId"],
      ["projectId"],
      ["projectId"],
      ["groupId"],
      ["groupId"],
    ]);
    expect(declared.map((item) => bodyOf(item) !== undefined)).toEqual([
      false,
      true,
      false,
      false,
      true,
      false,
      false,
      true,
      false,
      true,
      false,
      true,
      false,
      true,
    ]);
    for (const item of declared) {
      const body = bodyOf(item);
      if (body) expect(body.required, item.route.path).toBe(true);
    }
  });

  it("操作名不重复，且 listAdministeredProjects 排在 getProject 之前", () => {
    const ids = declared.map((item) => item.route.operationId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual([
      "listProjects",
      "createProject",
      "listAdministeredProjects",
      "getProject",
      "updateProject",
      "deleteProject",
      "getProjectAdmins",
      "setProjectAdmins",
      "getProjectCollaborators",
      "setProjectCollaborators",
      "getProjectAccess",
      "setProjectAccess",
      "getGroupProjects",
      "setGroupProjects",
    ]);
  });
});
