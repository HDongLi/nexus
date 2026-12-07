import type { paths } from "@nexus/api-client";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { api, callApi } from "./api.ts";

type OidcStatusOk = NonNullable<
  paths["/api/v1/auth/oidc/status"]["get"]["responses"][200]
>["content"]["application/json"];

/** 部署面模式：由后端通过 GET /api/v1/auth/oidc/status 宣告，前端据此裁剪导航与首页落点（AP-12）。 */
export type FaceMode = NonNullable<OidcStatusOk>["faceMode"];

/** 仅接受契约内的三种部署面；后端异常或未知值时安全回退到 "all"，不阻塞页面可用性。 */
export function parseFaceMode(value: unknown): FaceMode {
  if (value === "all" || value === "dev" || value === "prod") return value;
  return "all";
}

/** 读后端部署面模式；请求失败时静默回退 "all"（设计 P2「导航与面模式适配」）。 */
export async function fetchFaceMode(): Promise<FaceMode> {
  const outcome = await callApi(() => api.GET("/api/v1/auth/oidc/status"));
  if (!outcome.ok) return "all";
  return parseFaceMode(outcome.data.faceMode);
}

/**
 * 部署面模式查询（2026-12-07 W2-P2-FE）：
 * 独立使用 ["auth", "face-mode"] 缓存键，既在根路由重定向与侧栏之间复用，
 * 也避免与其他页面可能以不同返回形状缓存 ["auth", "oidc", "status"] 发生冲突。
 */
export const faceModeQuery = queryOptions({
  queryKey: ["auth", "face-mode"],
  queryFn: fetchFaceMode,
  retry: false,
  staleTime: 5 * 60_000,
});

/** 读取当前部署面模式，加载期间或失败时缺省为 "all"（AP-12）。 */
export function useFaceMode(): FaceMode {
  const query = useQuery(faceModeQuery);
  return query.data ?? "all";
}
