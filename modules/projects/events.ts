import { z } from "zod";
import { SLUG_PATTERN } from "./slug.ts";

/**
 * 工程模块发出的三个事件（规格的事件表）。名字带三层：模块.对象.动作。
 * subject 一律是工程编号：路径里的 `projectId` 用的也是它（规格「术语」）。
 * payload 里不许出现服务器上的路径（规格 P-35），所以只放编号、短名和操作者。
 */

/** 工程建成：仓库已可用，记录已落下。 */
export const PROJECT_CREATED = "projects.project.created" as const;
/** 显示名或头像字真的变了。没变的请求不发（规格 P-31）。 */
export const PROJECT_UPDATED = "projects.project.updated" as const;
/**
 * 工程删掉了（2026-12-02 加，规格 P-44）：和删记录在同一个事务里。
 * 编号和短名都记：短名删后可能被新工程重用（P-45），事后分得清是哪一个。
 */
export const PROJECT_DELETED = "projects.project.deleted" as const;
/**
 * 一次推送正常完成：`git-receive-pack` 那次请求以成功收场（规格 GA-21，2026-12-02）。
 * 拉取、克隆不发；没完成的推送（超时、超限、客户端断开、Git 那一侧失败）不发（规格 GA-22）。
 * `tokenId` 是经哪个访问令牌推进来的：令牌泄了，查得出（规格 GA-21 的来源）。
 */
export const GIT_PUSHED = "projects.git.pushed" as const;
/**
 * 一个组看得见的工程真的变了：管理员整体替换，或建工程自动挂上（人员规格的事件表，2026-11-28）。
 * subject 是组编号。删组时关系表的行随外键没了，这条不发（规格 G-39）。
 */
export const VISIBILITY_CHANGED = "projects.visibility.changed" as const;
/** 系统管理员变更或移交工程管理员（2026-12-10 T-0115，设计 2A §6.2）。 */
export const PROJECT_ADMINS_CHANGED = "projects.admins.changed" as const;
/** 系统管理员或本工程管理员变更 Dev 工程协作者（2026-12-10 T-0115，设计 2A §6.2）。 */
export const PROJECT_COLLABORATORS_CHANGED = "projects.collaborators.changed" as const;
/** 系统管理员或本工程管理员变更 Prod 工程访问组与直接访问用户（2026-12-10 T-0115，设计 2A §6.2）。 */
export const PROJECT_ACCESS_CHANGED = "projects.access.changed" as const;

const id = z.string().uuid();
const slug = z.string().regex(SLUG_PATTERN);
const oid = z.string().regex(/^[0-9a-f]{40}$/u);

/**
 * actorId 是调用者的账号编号。事件的主体是工程，不带操作者，事后就查不出是谁改的，
 * 所以每个由人触发的写事件都带上它（编排者 2026-11-27 采纳）。
 */
const actor = { projectId: id, slug, actorId: id };

export const projectCreatedPayload = z.strictObject({ ...actor });

/** 删掉了：和「建成」同样三个键（谁、哪个工程、短名）。 */
export const projectDeletedPayload = z.strictObject({ ...actor });

/** 一处改动的前后两个值。 */
const change = z.strictObject({ from: z.string(), to: z.string() });

/** changes 只列真变了的键，每个键带 from 和 to；一个都没有的事件是写错了，形状上就过不去。 */
export const projectUpdatedPayload = z.strictObject({
  ...actor,
  changes: z
    .strictObject({ displayName: change.optional(), avatar: change.optional() })
    .refine(
      (changes) => changes.displayName !== undefined || changes.avatar !== undefined,
      "changes 里至少要有一处改动",
    ),
});

/** 可见工程的 from、to 是编号的数组，按原样全量记，不记差集（人员规格事件表）。 */
const idListChange = z.strictObject({ from: z.array(id), to: z.array(id) });

export const visibilityChangedPayload = z.strictObject({
  groupId: id,
  actorId: id,
  changes: z.strictObject({ projectIds: idListChange }),
  cause: z.enum(["admin", "project_created"]),
});

/**
 * 推送事件的目标引用（规格 GA-21 的勘误，编排者裁决 6）：每项 `{ ref, before, after }`，四十位十六进制，删除是四十个 0。
 * 落定了的在 `applied`，没落定的在 `rejected`，不写原因。两个键要么都有、要么都没有（命令表读不出来时都不带）。
 */
export interface PushTarget {
  ref: string;
  before: string;
  after: string;
}

const pushTarget = z.strictObject({ ref: z.string().min(1), before: oid, after: oid });

export const gitPushedPayload = z
  .strictObject({
    projectId: id,
    slug,
    /** 令牌所属账号的编号。 */
    actorId: id,
    tokenId: id,
    applied: z.array(pushTarget).optional(),
    rejected: z.array(pushTarget).optional(),
  })
  .refine(
    (payload) => (payload.applied === undefined) === (payload.rejected === undefined),
    "applied 和 rejected 要么都有、要么都没有",
  );

export const projectAdminsChangedPayload = z.strictObject({
  projectId: id,
  actorId: id,
  addedUserIds: z.array(id),
  removedUserIds: z.array(id),
  userIds: z.array(id),
});

export const projectCollaboratorsChangedPayload = z.strictObject({
  projectId: id,
  actorId: id,
  addedUserIds: z.array(id),
  removedUserIds: z.array(id),
  userIds: z.array(id),
});

export const projectAccessChangedPayload = z.strictObject({
  projectId: id,
  actorId: id,
  groupIds: z.array(id),
  userIds: z.array(id),
  addedGroupIds: z.array(id),
  removedGroupIds: z.array(id),
  addedUserIds: z.array(id),
  removedUserIds: z.array(id),
});

export type ProjectUpdatedChanges = {
  displayName?: { from: string; to: string };
  avatar?: { from: string; to: string };
};
export type VisibilityChangedChanges = { projectIds: { from: string[]; to: string[] } };
export type ProjectCreatedPayload = z.output<typeof projectCreatedPayload>;
export type ProjectUpdatedPayload = z.output<typeof projectUpdatedPayload>;
export type ProjectDeletedPayload = z.output<typeof projectDeletedPayload>;
export type VisibilityChangedPayload = z.output<typeof visibilityChangedPayload>;
export type GitPushedPayload = z.output<typeof gitPushedPayload>;
export type ProjectAdminsChangedPayload = z.output<typeof projectAdminsChangedPayload>;
export type ProjectCollaboratorsChangedPayload = z.output<
  typeof projectCollaboratorsChangedPayload
>;
export type ProjectAccessChangedPayload = z.output<typeof projectAccessChangedPayload>;
