import { createGitRunner, createProjectsModule, createProjectsRepo } from "@nexus/projects";
import { projectsContract } from "@nexus/projects";
import { describe, expect, it } from "vitest";
import {
  core,
  field,
  fieldNames,
  json,
  keysOf,
  namesOf,
  type Operation,
  paramsOf,
  requiredOf,
  type Schema,
} from "./contract-shape.ts";
import { API_INFO, contractSources } from "./contract-sources.ts";
import { buildOpenApiDocument } from "./contract.ts";

/**
 * 工程模块两级管理员、Dev 协作者与 Prod 访问控制 7 条新增路由的契约单测（2026-12-10 T-0115，设计 2A §6.1、§7.2）。
 * 不起数据库、不起子进程：锁死 operationId、x-auth、严格字段集合、禁止泄露字段，以及静态路径先于参数路径的注册铁律。
 */

const doc = buildOpenApiDocument(contractSources(), API_INFO);
const paths = doc.paths ?? {};

const ADMINISTERED = "/api/v1/projects/administered";
const ADMINS = "/api/v1/projects/{projectId}/admins";
const COLLABORATORS = "/api/v1/projects/{projectId}/collaborators";
const ACCESS = "/api/v1/projects/{projectId}/access";

const op = (path: string, method: string): Operation => {
  const operation = (paths[path] as Record<string, unknown> | undefined)?.[method];
  if (operation === undefined) throw new Error(`契约里没有 ${method.toUpperCase()} ${path}`);
  return operation as Operation;
};

const strict = (schema: Schema, keys: string[], label: string): void => {
  const sorted = [...keys].sort();
  expect(keysOf(schema), label).toEqual(sorted);
  expect(requiredOf(schema).sort(), `${label} 的 required`).toEqual(sorted);
  expect(schema.additionalProperties, `${label} 的 additionalProperties`).toBe(false);
};

const bodyOf = (operation: Operation): Schema =>
  core(operation.requestBody?.content["application/json"]?.schema ?? {});

describe("两级管理员与双面工程赋权契约（2026-12-10 T-0115）", () => {
  it("7 条新增路由的 operationId、x-auth、cookieSession 与状态码严格符合设计 2A §6.1", () => {
    const listAdministered = op(ADMINISTERED, "get");
    const getAdmins = op(ADMINS, "get");
    const setAdmins = op(ADMINS, "put");
    const getCollab = op(COLLABORATORS, "get");
    const setCollab = op(COLLABORATORS, "put");
    const getAccess = op(ACCESS, "get");
    const setAccess = op(ACCESS, "put");

    const seven = [
      listAdministered,
      getAdmins,
      setAdmins,
      getCollab,
      setCollab,
      getAccess,
      setAccess,
    ];
    expect(seven.map((item) => item.operationId)).toEqual([
      "listAdministeredProjects",
      "getProjectAdmins",
      "setProjectAdmins",
      "getProjectCollaborators",
      "setProjectCollaborators",
      "getProjectAccess",
      "setProjectAccess",
    ]);
    expect(seven.map((item) => item["x-auth"])).toEqual([
      "user",
      "user",
      "admin",
      "user",
      "user",
      "user",
      "user",
    ]);
    for (const item of seven) {
      expect(item.security).toEqual([{ cookieSession: [] }]);
      expect(item.tags).toEqual(["projects"]);
    }
    expect(Object.keys(doc.components?.securitySchemes ?? {})).toEqual(["cookieSession"]);

    expect(paramsOf(listAdministered)).toEqual([]);
    expect(Object.keys(listAdministered.responses).sort()).toEqual(["200", "401", "500"]);

    for (const item of [getAdmins, setAdmins, getCollab, setCollab, getAccess, setAccess]) {
      expect(paramsOf(item), item.operationId).toEqual([["projectId", "path", true]]);
      expect(Object.keys(item.responses).sort(), item.operationId).toEqual([
        "200",
        "400",
        "401",
        "403",
        "404",
        "500",
      ]);
    }
  });

  it("listAdministeredProjects 在契约路由表与运行时绑定表中均排在 getProject 之前（防 {projectId} 误截）", () => {
    const contractIds = projectsContract.routes.map((entry) => entry.route.operationId);
    const adminIdx = contractIds.indexOf("listAdministeredProjects");
    const detailIdx = contractIds.indexOf("getProject");
    expect(adminIdx).toBeGreaterThanOrEqual(0);
    expect(detailIdx).toBeGreaterThan(adminIdx);

    const dummyMod = createProjectsModule({
      db: {} as never,
      repo: createProjectsRepo(),
      eventLog: { emit: async () => ({}) as never },
      root: "/tmp/unused",
      git: createGitRunner(),
      canSee: () => ({ kind: "all" }),
      groupExists: async () => true,
      deletionChecks: {
        sessions: async () => ({ runningSessions: 0, activeSandboxes: 0 }),
        bindings: async () => ({ enabledBindings: 0, runningReleases: 0 }),
        tasks: async () => ({ openTasks: 0 }),
      },
    });
    const bindingIds = dummyMod.bindings.map((binding) => binding.route.operationId);
    const bindAdminIdx = bindingIds.indexOf("listAdministeredProjects");
    const bindDetailIdx = bindingIds.indexOf("getProject");
    expect(bindAdminIdx).toBeGreaterThanOrEqual(0);
    expect(bindDetailIdx).toBeGreaterThan(bindAdminIdx);
  });

  it("请求体与响应体均为严格对象且数组上下界一致", () => {
    strict(json(op(ADMINISTERED, "get"), "200"), ["projectIds"], "listAdministeredProjects 200");

    strict(json(op(ADMINS, "get"), "200"), ["projectId", "userIds"], "getProjectAdmins 200");
    const putAdminsBody = bodyOf(op(ADMINS, "put"));
    strict(putAdminsBody, ["userIds"], "setProjectAdmins body");
    expect(field(putAdminsBody, "userIds")).toMatchObject({
      type: "array",
      minItems: 1,
      maxItems: 100,
    });
    strict(json(op(ADMINS, "put"), "200"), ["projectId", "userIds"], "setProjectAdmins 200");

    strict(
      json(op(COLLABORATORS, "get"), "200"),
      ["projectId", "adminUserIds", "editorUserIds"],
      "getProjectCollaborators 200",
    );
    const putCollabBody = bodyOf(op(COLLABORATORS, "put"));
    strict(putCollabBody, ["userIds"], "setProjectCollaborators body");
    expect(field(putCollabBody, "userIds")).toMatchObject({ type: "array", maxItems: 500 });
    strict(
      json(op(COLLABORATORS, "put"), "200"),
      ["projectId", "adminUserIds", "editorUserIds"],
      "setProjectCollaborators 200",
    );

    const accessGetOk = json(op(ACCESS, "get"), "200");
    strict(
      accessGetOk,
      ["projectId", "groupIds", "userIds", "availableGroups"],
      "getProjectAccess 200",
    );
    const groupItem = core(field(accessGetOk, "availableGroups").items as Schema);
    strict(groupItem, ["id", "name", "memberCount"], "availableGroups[]");
    expect(field(groupItem, "memberCount")).toMatchObject({ type: "integer", minimum: 0 });

    const putAccessBody = bodyOf(op(ACCESS, "put"));
    strict(putAccessBody, ["groupIds", "userIds"], "setProjectAccess body");
    expect(field(putAccessBody, "groupIds")).toMatchObject({ type: "array", maxItems: 200 });
    expect(field(putAccessBody, "userIds")).toMatchObject({ type: "array", maxItems: 500 });
    strict(
      json(op(ACCESS, "put"), "200"),
      ["projectId", "groupIds", "userIds"],
      "setProjectAccess 200",
    );
  });

  it("7 条路由的请求与响应均不含服务器路径、口令散列或密钥字段", () => {
    const forbidden = [
      "password",
      "passwordHash",
      "salt",
      "secret",
      "token",
      "root",
      "repoPath",
      "projectsRoot",
      "appRoot",
    ];
    for (const operation of [
      op(ADMINISTERED, "get"),
      op(ADMINS, "get"),
      op(ADMINS, "put"),
      op(COLLABORATORS, "get"),
      op(COLLABORATORS, "put"),
      op(ACCESS, "get"),
      op(ACCESS, "put"),
    ]) {
      const names = new Set([...namesOf(operation), ...fieldNames(json(operation, "200"))]);
      for (const bad of forbidden) {
        expect(names.has(bad), `${operation.operationId} 含禁止字段 ${bad}`).toBe(false);
      }
    }
  });
});
