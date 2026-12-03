/**
 * 兼容面对拍用的「照规格抄的那一份」（规格「外部契约（兼容）」两张表；设计 09「验证」，2026-12-03 T-0089）：
 * 九条路由的方法、成功体的形状、失败的状态码，清单条目的十个键，平台调工程的两样，和把实际值对一份形状的小工具。
 * 对拍的两个集成测试文件（data-jobs-contract-roundtrip、data-jobs-contract-failures）共用；不碰数据库、不依赖测试框架
 * （带断言的两个小工具 matches、failureBody 各自在测试文件里，依赖方向检查不许非测试文件 import vitest）。
 * 这一份要照规格写、不看平台的实现——平台的实际请求和回应拿去对，对不上就一条条列出来。
 */

/** 一份形状：键名和类型。数组是枚举；字符串叶子里类型名五个（见 TYPES），其余是照表写的字面值。 */
export type Shape = string | readonly string[] | { readonly [key: string]: Shape };
const TYPES: ReadonlySet<string> = new Set(["boolean", "integer", "string", "array", "stream"]);

const STATUSES = ["queued", "running", "done", "failed", "canceled"] as const;
const PHASES = ["receiving", "queued", "ingesting", "exporting", "done", "ready"] as const;

/** 规格甲表：九条路由的方法、路径、成功体的形状、失败的状态码。 */
export const ROUTES = {
  create: {
    method: "POST",
    path: "/api/datajobs",
    ok: { ok: "boolean", job: "integer", size: "integer" },
    failures: [400, 401, 403, 404],
  },
  list: {
    method: "GET",
    path: "/api/datajobs",
    ok: { jobs: "array" },
    failures: [400, 401, 403, 404],
  },
  export: {
    method: "POST",
    path: "/api/datajobs/export",
    ok: { ok: "boolean", job: "integer" },
    failures: [400, 401, 403, 404],
  },
  download: {
    method: "GET",
    path: "/api/datajobs/{job}/download",
    ok: "stream",
    failures: [400, 401, 403, 404, 410, 416],
  },
  begin: {
    method: "POST",
    path: "/api/datajobs/chunk/begin",
    ok: { ok: "boolean", sid: "string", offset: "integer" },
    failures: [400, 401, 403, 404],
  },
  probe: {
    method: "GET",
    path: "/api/datajobs/chunk",
    ok: { ok: "boolean", size: "integer" },
    failures: [400, 401, 403, 404],
  },
  append: {
    method: "POST",
    path: "/api/datajobs/chunk",
    ok: { ok: "boolean", size: "integer" },
    failures: [400, 401, 403, 404, 409, 413],
  },
  finish: {
    method: "POST",
    path: "/api/datajobs/chunk/finish",
    ok: { ok: "boolean", job: "integer", size: "integer" },
    failures: [400, 401, 403, 404],
  },
  abort: {
    method: "POST",
    path: "/api/datajobs/chunk/abort",
    ok: { ok: "boolean" },
    failures: [401, 403, 404],
  },
} as const;

/** 清单条目十个键。 */
export const ENTRY: Shape = {
  id: "integer",
  ts: "string",
  app: "string",
  filename: "string",
  kind: ["ingest", "export"],
  size: "integer",
  status: STATUSES,
  progress: { phase: PHASES, done: "integer", total: "integer" },
  error: "string",
  note: "string",
};

/** 规格乙表：平台调工程的两样。请求头的名字照表写（小写是 HTTP 头归一后的样子）。 */
const PROJECT_HEADERS = {
  "x-nexus-user": "nexus-queue",
  "x-nexus-role": "admin",
  "content-type": "application/json",
} as const;
export const PROJECT_CALL = {
  ingest: {
    method: "POST",
    path: "/api/ingest",
    headers: PROJECT_HEADERS,
    body: { staged_path: "string", filename: "string" },
  },
  export: {
    method: "POST",
    path: "/api/export",
    headers: PROJECT_HEADERS,
    body: { out_path: "string", filename: "string" },
  },
} as const;

/** 实际的值对一份形状：缺键、类型不对、不在枚举里的各记一条；多出来的键不算（规格 DJ-64）。 */
export function deviations(
  shape: Shape,
  actual: unknown,
  where: string,
  out: string[] = [],
): string[] {
  if (Array.isArray(shape)) {
    if (!shape.includes(actual as never)) {
      out.push(`${where}：${JSON.stringify(actual)} 不在 ${shape.join("|")} 里`);
    }
  } else if (typeof shape === "object") {
    if (actual === null || typeof actual !== "object" || Array.isArray(actual)) {
      out.push(`${where}：不是对象（${JSON.stringify(actual)}）`);
      return out;
    }
    for (const [key, inner] of Object.entries(shape)) {
      if (!(key in (actual as Record<string, unknown>))) {
        out.push(`${where}.${key}：缺了这个键`);
        continue;
      }
      deviations(inner as Shape, (actual as Record<string, unknown>)[key], `${where}.${key}`, out);
    }
  } else if (TYPES.has(shape)) {
    const value = actual;
    const fine =
      shape === "boolean"
        ? value === true
        : shape === "integer"
          ? Number.isInteger(value)
          : shape === "string" || shape === "stream"
            ? typeof value === "string"
            : shape === "array"
              ? Array.isArray(value)
              : false;
    if (!fine) out.push(`${where}：${JSON.stringify(value)} 不是 ${shape}`);
  } else if (actual !== shape) {
    // 不是类型名的叶子是照表写的字面值：请求头的值、方法、路径。
    out.push(`${where}：${JSON.stringify(actual)} 不等于 ${JSON.stringify(shape)}`);
  }
  return out;
}
