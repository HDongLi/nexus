import { api, callApi, type Outcome } from "./api.ts";
import type { FailureDetails } from "./failure.ts";
import type { ApiFailure } from "@nexus/api-client";
import type { DocEntry, DocUploadRecord } from "./project-docs.ts";

/**
 * 上传队列发请求的那一层（设计 10「上传怎么做」，2026-12-03 T-0092）：真实现是生成的客户端（apiTransport），
 * 单元测试换成假的。从 project-docs-upload.ts 拆出来只因为铁律 8 的 400 行线；队列本身只认这里的 UploadTransport 接口。
 */

/** 开传的三种结局，队列只认这三种（接口上的 201 新开、200 续传、200 冲突，规格 PD-13、PD-14）。 */
export type DocBeginResult =
  | { kind: "new"; upload: DocUploadRecord; offset: number }
  | { kind: "resume"; upload: DocUploadRecord; offset: number }
  | { kind: "conflict"; size: number };

/** 队列要发的五个请求。 */
export interface UploadTransport {
  begin(path: string, size: number, overwrite: boolean): Promise<Outcome<DocBeginResult>>;
  /** 追加一片：请求体是整片的原始字节，浏览器自己带上长度。replace 且 offset 是 0 才截断（规格 PD-17）。 */
  append(
    uploadId: string,
    offset: number,
    chunk: Blob,
    replace: boolean,
  ): Promise<Outcome<{ size: number }>>;
  finish(uploadId: string): Promise<Outcome<{ entry: DocEntry }>>;
  fail(uploadId: string, error: string): Promise<Outcome<{ upload: DocUploadRecord }>>;
  probe(path: string): Promise<Outcome<{ size: number }>>;
}

/** 一次失败的调用（lib/api.ts 的 Outcome 展开后的失败那一支）：对任何数据类型都算得上是一次失败的 Outcome。 */
export interface Failed {
  ok: false;
  failure: ApiFailure;
  details: FailureDetails;
}

/**
 * 用生成的客户端实现的 transport（规格 PD-48：取数走生成的客户端）。
 * 追加一片的请求体在生成的类型里是 string（裸 Schema 的 type: string）：这里把 File.slice() 的片段转一次类型交给它，
 * 用 bodySerializer 把片段原样交出去（不走 JSON），Content-Type 写明是字节流——客户端缺省会给请求体挂 JSON 的类型。
 * 浏览器对 Blob 请求体自己带 Content-Length：**不许用流当请求体**（设计 10「复核之后」N-1：不带长度、流着写才超限的那一片在收目录时有一条窄缝）。
 */
export function apiTransport(projectId: string): UploadTransport {
  const base = "/api/v1/projects/{projectId}/docs/uploads";
  const one = `${base}/{uploadId}`;
  return {
    async begin(path, size, overwrite) {
      const result = await callApi(() =>
        api.POST(base, {
          params: { path: { projectId } },
          body: overwrite ? { path, size, overwrite: true } : { path, size },
        }),
      );
      if (!result.ok) return result;
      const data = result.data;
      // 201 是新开的一条（没有 conflict 键）；200 按 conflict 分续传和冲突两种形状。
      if ("conflict" in data) {
        return data.conflict
          ? { ok: true, data: { kind: "conflict", size: data.size } }
          : { ok: true, data: { kind: "resume", upload: data.upload, offset: data.offset } };
      }
      return { ok: true, data: { kind: "new", upload: data.upload, offset: data.offset } };
    },
    append(uploadId, offset, chunk, replace) {
      return callApi(() =>
        api.POST(`${one}/chunks`, {
          params: {
            path: { projectId, uploadId },
            query: { offset: String(offset), ...(replace ? { replace: "1" as const } : {}) },
          },
          body: chunk as unknown as string,
          bodySerializer: (body) => body as unknown as Blob,
          headers: { "Content-Type": "application/octet-stream" },
        }),
      );
    },
    async finish(uploadId) {
      const result = await callApi(() =>
        api.POST(`${one}/finish`, { params: { path: { projectId, uploadId } }, body: {} }),
      );
      return result.ok ? { ok: true, data: { entry: result.data.entry } } : result;
    },
    fail(uploadId, error) {
      return callApi(() =>
        api.POST(`${one}/fail`, {
          params: { path: { projectId, uploadId } },
          body: { error },
        }),
      );
    },
    probe(path) {
      return callApi(() => api.GET(base, { params: { path: { projectId }, query: { path } } }));
    },
  };
}
