import { eventName, moduleName } from "@nexus/contracts";
import { describe, expect, it } from "vitest";
import {
  CHANGE_ACTIONS,
  ENTRY_CHANGED,
  ENTRY_DELETED,
  entryChangedPayload,
  entryDeletedPayload,
  FILE_UPLOADED,
  fileUploadedPayload,
  payloadSchemas,
} from "./events.ts";

/** 三个事件名与 payload 形状（规格 PD-43、PD-44）。不碰数据库。 */
const P = "87654321-8888-7777-8666-555555555555";
const U = "0123abcd-1111-2222-8333-444444444444";
const A = "10000000-0000-4000-8000-000000000001";

describe("三个事件（规格 PD-43）", () => {
  it("名字都是三段、过 eventName；source 过 moduleName", () => {
    for (const name of [FILE_UPLOADED, ENTRY_DELETED, ENTRY_CHANGED]) {
      expect(eventName.safeParse(name).success, name).toBe(true);
      expect(name.split("."), name).toHaveLength(3);
      expect(name.startsWith("project-docs.")).toBe(true);
    }
    expect(moduleName.safeParse("project-docs").success).toBe(true);
    expect(Object.keys(payloadSchemas).sort()).toEqual(
      [ENTRY_CHANGED, ENTRY_DELETED, FILE_UPLOADED].sort(),
    );
  });

  it("payload 的键集合与规格的事件表一致，多一个键当场拒绝", () => {
    const uploaded = { projectId: P, uploadId: U, path: "资料包/a.pdf", size: 10, actorId: A };
    expect(fileUploadedPayload.parse(uploaded)).toEqual(uploaded);
    expect(fileUploadedPayload.safeParse({ ...uploaded, root: "/srv" }).success).toBe(false);
    expect(fileUploadedPayload.safeParse({ ...uploaded, content: "x" }).success).toBe(false);

    const deleted = {
      projectId: P,
      path: "资料包",
      kind: "directory",
      files: 3,
      bytes: 30,
      actorId: A,
    };
    expect(entryDeletedPayload.parse(deleted)).toEqual(deleted);
    expect(entryDeletedPayload.safeParse({ ...deleted, kind: "symlink" }).success).toBe(false);
    expect(entryDeletedPayload.safeParse({ ...deleted, files: -1 }).success).toBe(false);

    const changed = { projectId: P, path: "资料包/报 (1).pdf", action: "copied", actorId: A };
    expect(entryChangedPayload.parse(changed)).toEqual(changed);
    for (const action of CHANGE_ACTIONS)
      expect(entryChangedPayload.safeParse({ ...changed, action }).success, action).toBe(true);
    expect(entryChangedPayload.safeParse({ ...changed, action: "deleted" }).success).toBe(false);
    expect(entryChangedPayload.safeParse({ ...changed, from: "资料包/报.pdf" }).success).toBe(
      false,
    );
  });
});
