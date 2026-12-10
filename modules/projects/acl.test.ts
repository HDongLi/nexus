import { afterEach, describe, expect, it } from "vitest";
import {
  PROJECT_ACCESS_CHANGED,
  PROJECT_ADMINS_CHANGED,
  PROJECT_COLLABORATORS_CHANGED,
} from "./events.ts";
import { devCallerScope, type Caller } from "./shared.ts";
import { projectRow, T0 } from "./testing/fake.ts";
import { ALICE_CALLER, BOB, CHIEF, setup, type Harness } from "./testing/setup.ts";

const PROJ_A = "30000000-0000-4000-8000-000000000001";
const PROJ_B = "30000000-0000-4000-8000-000000000002";
const CAROL_ID = "10000000-0000-4000-8000-000000000004";
const DAVE_ID = "10000000-0000-4000-8000-000000000005";
const GROUP_1 = "40000000-0000-4000-8000-000000000001";
const CAROL: Caller = { id: CAROL_ID, isAdmin: false, groupIds: [] };
const DAVE: Caller = { id: DAVE_ID, isAdmin: false, groupIds: [] };

const opened: Harness[] = [];
afterEach(async () => {
  for (const harness of opened.splice(0)) await harness.removeAll();
});

const open = async (options: Parameters<typeof setup>[0] = {}): Promise<Harness> => {
  const harness = await setup(options);
  opened.push(harness);
  return harness;
};

describe("两级管理员、协作者与访问控制用例（2026-12-10 T-0115）", () => {
  it("新建工程同事务自动写入 role=admin，不额外发射 admins.changed 事件（E1-S4）", async () => {
    const harness = await open();
    const created = await harness.service.create(ALICE_CALLER, { slug: "auto-admin" }, "req-1");
    if (created.kind !== "ok") throw new Error("expected ok");

    expect(await harness.service.isProjectAdmin(created.project.id, ALICE_CALLER.id)).toBe(true);
    expect(await harness.service.listAdministeredProjectIds(ALICE_CALLER.id)).toEqual([
      created.project.id,
    ]);
    expect(harness.eventLog.emitted.map((e) => e.type)).toEqual(["projects.project.created"]);
  });

  it("系统管理员移交工程管理员后，原创建者失去 PATCH/DELETE/管协作者权限，幂等重发不发事件（E1-S4）", async () => {
    const harness = await open({
      seed: [projectRow({ id: PROJ_A, slug: "alpha", createdById: ALICE_CALLER.id })],
    });
    // 先把原创建者加为协作者，确保移交管理员后工程对其仍可见但管理写操作回 forbidden
    await harness.service.setProjectCollaborators(
      ALICE_CALLER,
      PROJ_A,
      [CAROL_ID],
      "req-collab-init",
    );
    harness.eventLog.emitted.length = 0;

    const transferred = await harness.service.setProjectAdmins(
      CHIEF.id,
      PROJ_A,
      [BOB.id],
      "req-transfer",
    );
    expect(transferred).toEqual({ kind: "ok", projectId: PROJ_A, userIds: [BOB.id] });
    expect(harness.eventLog.emitted).toEqual([
      {
        type: PROJECT_ADMINS_CHANGED,
        source: "projects",
        subject: PROJ_A,
        payload: {
          projectId: PROJ_A,
          actorId: CHIEF.id,
          addedUserIds: [BOB.id],
          removedUserIds: [ALICE_CALLER.id],
          userIds: [BOB.id],
        },
        occurredAt: T0.toISOString(),
        traceId: "req-transfer",
      },
    ]);

    // 幂等重发不写不发
    await harness.service.setProjectAdmins(CHIEF.id, PROJ_A, [BOB.id], "req-noop");
    expect(harness.eventLog.emitted).toHaveLength(1);

    // 新管理员 bob 把 alice 设为 editor：alice 可见可编辑，但改名/删除/管协作者均被拒为 forbidden
    await harness.service.setProjectCollaborators(BOB, PROJ_A, [ALICE_CALLER.id], "req-demote");
    expect(await harness.service.canEdit(ALICE_CALLER, PROJ_A)).toBe(true);
    expect(await harness.service.update(ALICE_CALLER, PROJ_A, { displayName: "越权" })).toEqual({
      kind: "forbidden",
    });
    expect(await harness.service.remove(ALICE_CALLER, PROJ_A)).toEqual({ kind: "forbidden" });
    expect(await harness.service.getProjectCollaborators(ALICE_CALLER, PROJ_A)).toEqual({
      kind: "forbidden",
    });
    expect(await harness.service.update(BOB, PROJ_A, { displayName: "乙接管" })).toMatchObject({
      kind: "ok",
    });
  });

  it("复合主键正交隔离：viewer 生产权限绝不进入 canEdit/listEditable，收回 editor 不误删 viewer（E1-S2、E1-S3）", async () => {
    const groups = [{ id: GROUP_1, name: "市场部", memberCount: 3 }];
    const harness = await open({
      seed: [
        projectRow({ id: PROJ_A, slug: "alpha", createdById: ALICE_CALLER.id }),
        projectRow({ id: PROJ_B, slug: "beta", createdById: BOB.id }),
      ],
      aclQueries: {
        listGroupSummaries: async () => groups,
        groupsExist: async (ids) => ids.every((id) => id === GROUP_1),
        usersExist: async () => true,
      },
    });

    // 授予 DAVE 为 Prod viewer + GROUP_1 访问权，同时在 Dev 授予 CAROL 与 DAVE 为 editor（传入 ALICE 自动剔除重复）
    const access = await harness.service.setProjectAccess(
      ALICE_CALLER,
      PROJ_A,
      { groupIds: [GROUP_1], userIds: [DAVE_ID] },
      "req-acc",
    );
    expect(access).toEqual({
      kind: "ok",
      projectId: PROJ_A,
      groupIds: [GROUP_1],
      userIds: [DAVE_ID],
    });
    expect(harness.eventLog.emitted.at(-1)).toMatchObject({
      type: PROJECT_ACCESS_CHANGED,
      subject: PROJ_A,
      payload: {
        projectId: PROJ_A,
        actorId: ALICE_CALLER.id,
        groupIds: [GROUP_1],
        userIds: [DAVE_ID],
        addedGroupIds: [GROUP_1],
        removedGroupIds: [],
        addedUserIds: [DAVE_ID],
        removedUserIds: [],
      },
    });

    const collab = await harness.service.setProjectCollaborators(
      ALICE_CALLER,
      PROJ_A,
      [ALICE_CALLER.id, CAROL_ID, DAVE_ID],
      "req-col",
    );
    expect(collab).toEqual({
      kind: "ok",
      projectId: PROJ_A,
      adminUserIds: [ALICE_CALLER.id],
      editorUserIds: [CAROL_ID, DAVE_ID].sort(),
    });
    expect(harness.eventLog.emitted.at(-1)?.type).toBe(PROJECT_COLLABORATORS_CHANGED);

    // 收回 DAVE 的 editor：DAVE 仍保留 Prod viewer（canSee 为真、viewerCoverage 为 1），但 canEdit 立即翻假
    await harness.service.setProjectCollaborators(ALICE_CALLER, PROJ_A, [CAROL_ID], "req-revoke");
    expect(await harness.service.canSee(DAVE, PROJ_A)).toBe(true);
    expect(await harness.service.canEdit(DAVE, PROJ_A)).toBe(false);
    expect(await harness.service.listEditable(DAVE)).toEqual([]);
    expect((await harness.service.viewerCoverageByProject()).get(PROJ_A)).toBe(1);
    expect(await harness.service.getProjectAccess(ALICE_CALLER, PROJ_A)).toEqual({
      kind: "ok",
      projectId: PROJ_A,
      groupIds: [GROUP_1],
      userIds: [DAVE_ID],
      availableGroups: groups,
    });
  });

  it("devCallerScope 在纯粹 Dev 面严格忽略 project_groups 与 viewer，仅放行 admin 与 editor", async () => {
    const harness = await open({
      seed: [projectRow({ id: PROJ_A, slug: "alpha", createdById: ALICE_CALLER.id })],
      canSee: devCallerScope,
      canEdit: devCallerScope,
    });
    await harness.service.setGroupProjects(CHIEF.id, GROUP_1, [PROJ_A]);
    const groupMember: Caller = { id: DAVE_ID, isAdmin: false, groupIds: [GROUP_1] };

    expect(await harness.service.canSee(groupMember, PROJ_A)).toBe(false);
    expect(await harness.service.canEdit(groupMember, PROJ_A)).toBe(false);
    expect(await harness.service.list(groupMember)).toEqual([]);

    await harness.service.setProjectCollaborators(ALICE_CALLER, PROJ_A, [CAROL_ID]);
    expect(await harness.service.canSee(CAROL, PROJ_A)).toBe(true);
    expect(await harness.service.canEdit(CAROL, PROJ_A)).toBe(true);
  });
});
