import { z } from "zod";

/**
 * 工程文档模块发出的三个事件（规格的事件表，2026-12-03 T-0091；设计 10「事件」）。
 * 名字都是三段，现有 eventName 放行；source 是模块名 `project-docs`（规格的勘误：驼峰过不了形状闸）；subject 是工程编号。
 * payload 全是 strictObject：发出去之前先过形状（shared.ts 的上下文），多一个键当场抛——PD-44（不带服务器上的位置、
 * 不带文件内容）靠这道闸保住。三个都由人触发，所以都带 actorId 和该请求的 traceId（等于响应头 x-request-id）。
 *
 * 读、搜索、下载、探测、开传、追加、放弃、清扫不发事件（规格 PD-43）：放弃和清扫只改记录，没有事件可发。
 */

const id = z.string().uuid();
const count = z.number().int().min(0);

/** 一次上传收口成功（记录置完成的同一个事务）。size 是盘上核过的字节数。 */
export const FILE_UPLOADED = "project-docs.file.uploaded" as const;
/** 删除了一个条目（盘上删完之后的事务）。path 是被删的相对路径；files、bytes 是数清了的件数和字节数。 */
export const ENTRY_DELETED = "project-docs.entry.deleted" as const;
/**
 * 一个条目有了、改名了、多出一份、挪了地方、正文被整体覆盖（盘上改完之后的事务）。path 是**新位置**；
 * 事件里不带旧路径（规格的键表没列，就不加）。
 */
export const ENTRY_CHANGED = "project-docs.entry.changed" as const;

export const CHANGE_ACTIONS = ["created", "renamed", "copied", "moved", "edited"] as const;
export type ChangeAction = (typeof CHANGE_ACTIONS)[number];
export type EntryKind = "directory" | "file";

export const fileUploadedPayload = z.strictObject({
  projectId: id,
  uploadId: id,
  path: z.string().min(1),
  size: count,
  actorId: id,
});

export const entryDeletedPayload = z.strictObject({
  projectId: id,
  path: z.string().min(1),
  kind: z.enum(["directory", "file"]),
  files: count,
  bytes: count,
  actorId: id,
});

export const entryChangedPayload = z.strictObject({
  projectId: id,
  path: z.string().min(1),
  action: z.enum(CHANGE_ACTIONS),
  actorId: id,
});

/** 事件类型到 payload 形状的登记。shared.ts 的 emit 按它查，多一个键当场抛。 */
export const payloadSchemas: Record<string, z.ZodType> = {
  [FILE_UPLOADED]: fileUploadedPayload,
  [ENTRY_DELETED]: entryDeletedPayload,
  [ENTRY_CHANGED]: entryChangedPayload,
};

export type FileUploadedPayload = z.output<typeof fileUploadedPayload>;
export type EntryDeletedPayload = z.output<typeof entryDeletedPayload>;
export type EntryChangedPayload = z.output<typeof entryChangedPayload>;
