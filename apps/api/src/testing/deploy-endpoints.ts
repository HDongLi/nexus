// deploy-endpoints.ts（2026-12-04，T-0097 并入主干时从 deploy-stage.ts 拆出）：发布一族的测试都在用的路由小抄和
// 连接档案的例子——纯常量加一个纯函数，谁都不依赖。拆的原因是 deploy-stage.ts 随两片各自的增长过了 400 行（铁律 8：
// 拆文件，不调限额）；deploy-stage.ts 原样转出，引用方不用改。
/** 请求只带页面开发服务器的 Host（同 kit 的 call）。 */
export const HOST = { host: "127.0.0.1:4261" } as const;

export const DEPLOY = {
  bindings: "/api/v1/bindings",
  binding: (id: string): string => `/api/v1/bindings/${id}`,
  disable: (id: string): string => `/api/v1/bindings/${id}/disable`,
  enable: (id: string): string => `/api/v1/bindings/${id}/enable`,
  preflight: (id: string): string => `/api/v1/bindings/${id}/releases/preflight`,
  release: (id: string): string => `/api/v1/bindings/${id}/releases`,
  rollback: (id: string): string => `/api/v1/bindings/${id}/rollback`,
  releases: "/api/v1/releases",
  detail: (id: string): string => `/api/v1/releases/${id}`,
  log: (id: string): string => `/api/v1/releases/${id}/log`,
} as const;

export const SERVERS = {
  list: "/api/v1/servers",
  settings: (id: string): string => `/api/v1/servers/${id}/settings`,
} as const;
export const PROJECTS = { list: "/api/v1/projects" } as const;

/** 一台像样的服务器的连接档案和应用根目录（设计 06b 的例子）。 */
export const PROFILE = { user: "deploy", host: "10.0.0.1", port: 22 } as const;
export const APP_ROOT = "/srv/apps";

/** 一份部署声明（设计 06b「部署声明」的例子）：不带构建、不带迁移；extra 并进去改写。 */
export function declaration(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    start: "node dist/main.js",
    port: 8080,
    healthPath: "/api/health",
    ...extra,
  });
}
