import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import {
  contentSchema,
  createDirectoryRequest,
  createFileRequest,
  destinationRequest,
  entryListSchema,
  folderListSchema,
  locationSchema,
  optionalPathQuery,
  projectIdParams,
  removedSchema,
  renameEntryRequest,
  requiredPathQuery,
  searchQuery,
  singleEntrySchema,
  writeContentRequest,
} from "./schemas.ts";

/**
 * 浏览与管理的十三条路由声明（设计 10「契约」的路由表第 1 到 13 条，规格 PD-01；2026-12-03 T-0091）。
 * 只有形状，没有行为：生成契约文档时只读声明，不起数据库（铁律 5）。
 *
 * 十八条都在 `/api/v1/projects/{projectId}/docs` 下，访问级别都是 user；看不见工程一律 404，由处理函数问工程模块的判定（规格 PD-03）。
 * 归这一片的旧路径（`/api/projects/{name}/docs/…` 一族）不保留：访问闸对没有声明的路由本来就回 404，模块不写代码。
 */

const BASE = `${API_PREFIX}/projects/{projectId}/docs`;
const ENTRIES = `${BASE}/entries`;

export const listDocEntriesRoute = route("user", {
  method: "get",
  path: `${ENTRIES}`,
  operationId: "listDocEntries",
  summary: "列目录",
  description:
    "一个目录的直接子项：文件夹在前，各组按名字不分大小写排序；至多 5000 项，多了 truncated 真。path 省略或空串是文档根。只读盘，不建任何东西。目录不存在 404（工程还没有文档时也是）；路径是文件 400。",
  tags: ["project-docs"],
  request: { params: projectIdParams, query: optionalPathQuery },
  responses: {
    200: json(entryListSchema, "直接子项"),
    ...errors(400, 401, 404, 500),
  },
});

export const listDocFoldersRoute = route("user", {
  method: "get",
  path: `${BASE}/tree`,
  operationId: "listDocFolders",
  summary: "子文件夹",
  description:
    "只回是文件夹的子项，给左边的树逐层展开用；每一层是一次独立的读。path 省略或空串是文档根。",
  tags: ["project-docs"],
  request: { params: projectIdParams, query: optionalPathQuery },
  responses: {
    200: json(folderListSchema, "子文件夹"),
    ...errors(400, 401, 404, 500),
  },
});

export const createDocDirectoryRoute = route("user", {
  method: "post",
  path: `${BASE}/directories`,
  operationId: "createDocDirectory",
  summary: "新建文件夹",
  description:
    "path 是要建的文件夹自己的相对路径。父目录不存在 404；已有同名的（文件或文件夹）409，不自动改名。",
  tags: ["project-docs"],
  request: {
    params: projectIdParams,
    body: { required: true, content: { "application/json": { schema: createDirectoryRequest } } },
  },
  responses: {
    201: json(singleEntrySchema, "建好了"),
    ...errors(400, 401, 403, 404, 409, 500),
  },
});

export const createDocFileRoute = route("user", {
  method: "post",
  path: `${BASE}/files`,
  operationId: "createDocFile",
  summary: "新建空文件",
  description: "建一个 0 字节的文件。已有同名就自动改成「 (N)」，回应里给出实际用上的名字。",
  tags: ["project-docs"],
  request: {
    params: projectIdParams,
    body: { required: true, content: { "application/json": { schema: createFileRequest } } },
  },
  responses: {
    201: json(singleEntrySchema, "建好了"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const renameDocEntryRoute = route("user", {
  method: "patch",
  path: ENTRIES,
  operationId: "renameDocEntry",
  summary: "改名",
  description: "只改最后一段，位置不变；文件和文件夹都行。同目录已有同名就自动改成「 (N)」。",
  tags: ["project-docs"],
  request: {
    params: projectIdParams,
    body: { required: true, content: { "application/json": { schema: renameEntryRequest } } },
  },
  responses: {
    200: json(singleEntrySchema, "改名后的"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const copyDocEntryRoute = route("user", {
  method: "post",
  path: `${ENTRIES}/copy`,
  operationId: "copyDocEntry",
  summary: "复制",
  description:
    "源不动，destination（省略就是文档根）里多出一份：文件复制内容，文件夹整棵复制。目标文件夹不存在一并建出来；已有同名自动「 (N)」。",
  tags: ["project-docs"],
  request: {
    params: projectIdParams,
    body: { required: true, content: { "application/json": { schema: destinationRequest } } },
  },
  responses: {
    201: json(singleEntrySchema, "新位置上的"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const moveDocEntryRoute = route("user", {
  method: "post",
  path: `${ENTRIES}/move`,
  operationId: "moveDocEntry",
  summary: "移动",
  description:
    "destination（省略就是文档根）不存在一并建出来；已有同名自动「 (N)」。不能把文件夹移进它自己的子树（400）。移走后源位置上变空的上级文件夹一路清到文档根。目标就是源所在的文件夹时什么都不动。",
  tags: ["project-docs"],
  request: {
    params: projectIdParams,
    body: { required: true, content: { "application/json": { schema: destinationRequest } } },
  },
  responses: {
    200: json(singleEntrySchema, "新位置上的"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const deleteDocEntryRoute = route("user", {
  method: "delete",
  path: ENTRIES,
  operationId: "deleteDocEntry",
  summary: "删除",
  description:
    "物理删除，没有回收站。回应删掉的是哪一种、几个文件、多少字节。变空的上级文件夹一路清到文档根，文档根不删。",
  tags: ["project-docs"],
  request: { params: projectIdParams, query: requiredPathQuery },
  responses: {
    200: json(removedSchema, "删掉了"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const downloadDocFileRoute = route("user", {
  method: "get",
  path: `${BASE}/download`,
  operationId: "downloadDocFile",
  summary: "下载",
  description:
    "文件的字节流，一块一块回；Content-Disposition 带中文名（filename*）和 ASCII 兜底名。现在不支持 Range，带了也回 200 整份。正在上传的文件下载到的是此刻盘上的那一段。",
  tags: ["project-docs"],
  request: { params: projectIdParams, query: requiredPathQuery },
  responses: {
    200: {
      description: "文件的字节流",
      content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } },
    },
    ...errors(400, 401, 404, 500),
  },
});

export const readDocContentRoute = route("user", {
  method: "get",
  path: `${BASE}/content`,
  operationId: "readDocContent",
  summary: "读文本",
  description:
    "以 UTF-8 解码回正文（BOM 和换行原样）。超过 1 MiB 413，一个字节都不读；解不成 UTF-8 422。",
  tags: ["project-docs"],
  request: { params: projectIdParams, query: requiredPathQuery },
  responses: {
    200: json(contentSchema, "正文"),
    ...errors(400, 401, 404, 413, 422, 500),
  },
});

export const writeDocContentRoute = route("user", {
  method: "put",
  path: `${BASE}/content`,
  operationId: "writeDocContent",
  summary: "写文本",
  description: "整体覆盖一个已存在的文件（UTF-8）。不存在 404；正文超过 1 MiB 413，文件不动。",
  tags: ["project-docs"],
  request: {
    params: projectIdParams,
    body: { required: true, content: { "application/json": { schema: writeContentRequest } } },
  },
  responses: {
    200: json(singleEntrySchema, "写完后的"),
    ...errors(400, 401, 403, 404, 413, 500),
  },
});

export const searchDocEntriesRoute = route("user", {
  method: "get",
  path: `${BASE}/search`,
  operationId: "searchDocEntries",
  summary: "按文件名搜索",
  description:
    "在整个文档目录里找名字包含这个词的条目（文件和文件夹，不分大小写），至多 200 条，多了 truncated 真。空词回空。只搜文件名。",
  tags: ["project-docs"],
  request: { params: projectIdParams, query: searchQuery },
  responses: {
    200: json(entryListSchema, "命中的条目"),
    ...errors(400, 401, 404, 500),
  },
});

export const readDocLocationRoute = route("user", {
  method: "get",
  path: `${BASE}/location`,
  operationId: "readDocLocation",
  summary: "文档目录在服务器上的位置",
  description:
    "只回这一样：这个工程的文档目录在服务器上的路径，建没建出来都回。给代理说文档在这里时填它。只有看得见这个工程的人拿得到。",
  tags: ["project-docs"],
  request: { params: projectIdParams },
  responses: {
    200: json(locationSchema, "位置"),
    ...errors(400, 401, 404, 500),
  },
});
