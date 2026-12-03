import type { ApiFailure } from "@nexus/api-client";
import type { DocEntry, DocUploadRecord, UploadItem } from "./project-docs.ts";
import {
  createUploadQueue,
  type UploadQueue,
  type UploadQueueOptions,
} from "./project-docs-upload.ts";
import type { DocBeginResult, Failed, UploadTransport } from "./project-docs-upload-transport.ts";

/**
 * 上传队列单元测试的假服务器和脚手架（2026-12-03 T-0092）。只被 project-docs-upload*.test.ts 引用，产品代码不碰它。
 * 放在单独的文件里只因为铁律 8 的 400 行线：两份测试共用同一个假服务器，行为照规格 PD-12 到 PD-21。
 */

export const MIB = 1024 * 1024;

export const record = (id: string, path: string, declared: number): DocUploadRecord => ({
  id,
  projectId: "p1",
  path,
  declaredBytes: declared,
  receivedBytes: 0,
  status: "uploading",
  reason: "",
  createdById: "me",
  createdAt: "2026-12-03T00:00:00.000Z",
  finishedAt: null,
});

export const entryOf = (path: string, size: number): DocEntry => ({
  path,
  name: path,
  kind: "file",
  size,
  modifiedAt: "2026-12-03T00:00:00.000Z",
  mimeType: "text/plain",
  hasChildren: false,
});

/** 一次失败的回应。 */
export const fail = (status: number, code: string, message = ""): Failed => ({
  ok: false,
  failure: { status, code, message, requestId: "r-1" } satisfies ApiFailure,
  details: {},
});

/**
 * 假的服务器：盘上字节数、上传记录都记在内存里。偏移不对 409、长度不等 409、记录没了 404、
 * 盘上有字节且不带覆盖旗是冲突；每一次调用记进 calls，测试对着这个清单断言次序。
 */
export function fakeServer() {
  const disk = new Map<string, number>();
  const records = new Map<string, { path: string; declared: number }>();
  const calls: string[] = [];
  let count = 0;
  const transport: UploadTransport = {
    async begin(path, size, overwrite): Promise<Failed | { ok: true; data: DocBeginResult }> {
      calls.push(`begin ${path} ${String(size)}${overwrite ? " overwrite" : ""}`);
      const onDisk = disk.get(path) ?? 0;
      if (onDisk > 0 && !overwrite) return { ok: true, data: { kind: "conflict", size: onDisk } };
      count += 1;
      const id = `u${String(count)}`;
      records.set(id, { path, declared: size });
      return { ok: true, data: { kind: "new", upload: record(id, path, size), offset: 0 } };
    },
    async append(uploadId, offset, chunk, replace) {
      calls.push(
        `append ${uploadId} ${String(offset)} ${String(chunk.size)}${replace ? " replace" : ""}`,
      );
      const rec = records.get(uploadId);
      if (rec === undefined) return fail(404, "project_docs_not_found");
      const onDisk = disk.get(rec.path) ?? 0;
      if (!(replace && offset === 0) && onDisk !== offset)
        return fail(
          409,
          "project_docs_offset_mismatch",
          `盘上已经有 ${String(onDisk)} 字节，从那里接着传`,
        );
      disk.set(rec.path, offset + chunk.size);
      return { ok: true, data: { size: offset + chunk.size } };
    },
    async finish(uploadId) {
      calls.push(`finish ${uploadId}`);
      const rec = records.get(uploadId);
      if (rec === undefined) return fail(404, "project_docs_not_found");
      const onDisk = disk.get(rec.path) ?? 0;
      if (onDisk !== rec.declared) return fail(409, "project_docs_size_mismatch");
      return { ok: true, data: { entry: entryOf(rec.path, onDisk) } };
    },
    async fail(uploadId, error) {
      calls.push(`fail ${uploadId} ${error}`);
      return { ok: true, data: { upload: record(uploadId, "", 0) } };
    },
    async probe(path) {
      calls.push(`probe ${path}`);
      return { ok: true, data: { size: disk.get(path) ?? 0 } };
    },
  };
  return { transport, disk, records, calls };
}

/** 一个队列、假的 sleep（立刻回、记下间隔）、收场和第一片的事件、等它闲下来的小命令。 */
export function harness(extra: Partial<UploadQueueOptions> = {}) {
  const server = fakeServer();
  const sleeps: number[] = [];
  const events: string[] = [];
  const queue: UploadQueue = createUploadQueue({
    transport: server.transport,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    onSettled: (item: UploadItem) => events.push(`settled ${item.path} ${item.status}`),
    onFirstChunk: (item: UploadItem) => events.push(`first ${item.path}`),
    ...extra,
  });
  /** 等队列闲下来（没有排队中和上传中的行）；假的 sleep 立刻回，所以几拍就够了。 */
  const idle = async (): Promise<void> => {
    for (let tick = 0; tick < 200; tick++) {
      const busy = queue.items.some(
        (item) => item.status === "queued" || item.status === "uploading",
      );
      if (!busy) return;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    throw new Error("队列没有停下来");
  };
  /** 停了之后行上的状态不再变，不能等它「闲下来」：只等几拍看它没有再发请求。 */
  const settle = async (): Promise<void> => {
    for (let tick = 0; tick < 20; tick++) await new Promise((resolve) => setTimeout(resolve, 0));
  };
  const file = (path: string, size: number) => ({
    path,
    size,
    source: new Blob([new Uint8Array(size)]),
  });
  return { queue, server, sleeps, events, idle, settle, file };
}
