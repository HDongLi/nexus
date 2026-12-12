import { useCallback, useEffect, useState } from "react";
import type { FaceMode } from "./face-mode.ts";

/**
 * 三态双视角侧栏导航的纯规则与状态钩子（AP-12；2026-12-11 T-0124 设计 §3.2）。
 * - `prod` 面固定 `"portal"`（应用门户）；
 * - `dev` 面固定 `"dev"`（研发中枢）；
 * - `all` 面支持 `[应用门户 | 研发中枢]` 分段切换，按路由自动同步并在中性路由保持当前视角不跳变。
 */
export const NAV_PERSPECTIVE_STORAGE_KEY = "nexus.nav.perspective";

export type NavPerspective = "portal" | "dev";
export type RoutePerspective = NavPerspective | "neutral";

const PORTAL_ROUTE_PREFIXES: readonly string[] = ["/apps", "/my-feedback", "/prod"];
const DEV_ROUTE_PREFIXES: readonly string[] = [
  "/dev",
  "/stalker",
  "/literature",
  "/cybernetics",
  "/agent-topology",
  "/projects",
  "/sessions",
  "/mcp-gateway",
  "/servers",
  "/receipts",
];

function matchesSegmentPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

export function parseNavPerspective(raw: unknown): NavPerspective | null {
  if (raw === "portal" || raw === "dev") return raw;
  return null;
}

/** 按路径划分门户专属、研发专属与双面共有/中性路由（设计 §3.2 真值表）。 */
export function classifyRoutePerspective(pathname: string): RoutePerspective {
  if (pathname === "/") return "dev";
  for (const prefix of PORTAL_ROUTE_PREFIXES) {
    if (matchesSegmentPrefix(pathname, prefix)) return "portal";
  }
  for (const prefix of DEV_ROUTE_PREFIXES) {
    if (matchesSegmentPrefix(pathname, prefix)) return "dev";
  }
  return "neutral";
}

export function readStoredPerspective(
  storage?: Pick<Storage, "getItem"> | null | undefined,
): NavPerspective {
  try {
    const target =
      storage !== undefined ? storage : typeof window !== "undefined" ? window.localStorage : null;
    if (target === null) return "dev";
    return parseNavPerspective(target.getItem(NAV_PERSPECTIVE_STORAGE_KEY)) ?? "dev";
  } catch {
    return "dev";
  }
}

export function writeStoredPerspective(
  perspective: NavPerspective,
  storage?: Pick<Storage, "setItem"> | null | undefined,
): void {
  try {
    const target =
      storage !== undefined ? storage : typeof window !== "undefined" ? window.localStorage : null;
    target?.setItem(NAV_PERSPECTIVE_STORAGE_KEY, perspective);
  } catch {
    // 隐私模式或配额受限时静默回退内存态，不阻断导航。
  }
}

export interface ResolvedPerspective {
  perspective: NavPerspective;
  shouldPersist: boolean;
}

/** 根据部署面模式、当前路径与已记忆视角推导生效视角及是否回写 localStorage。 */
export function resolveEffectivePerspective(
  faceMode: FaceMode,
  pathname: string,
  current: NavPerspective,
): ResolvedPerspective {
  if (faceMode === "prod") return { perspective: "portal", shouldPersist: false };
  if (faceMode === "dev") return { perspective: "dev", shouldPersist: false };
  const routeKind = classifyRoutePerspective(pathname);
  if (routeKind === "portal") return { perspective: "portal", shouldPersist: true };
  if (routeKind === "dev") return { perspective: "dev", shouldPersist: true };
  return { perspective: current, shouldPersist: false };
}

export function useNavPerspective(faceMode: FaceMode, pathname: string) {
  const [stored, setStored] = useState<NavPerspective>(() => readStoredPerspective());
  const resolved = resolveEffectivePerspective(faceMode, pathname, stored);

  useEffect(() => {
    if (faceMode !== "all" || !resolved.shouldPersist) return;
    if (stored !== resolved.perspective) {
      setStored(resolved.perspective);
    }
    writeStoredPerspective(resolved.perspective);
  }, [faceMode, resolved.perspective, resolved.shouldPersist, stored]);

  const selectPerspective = useCallback((next: NavPerspective): void => {
    setStored(next);
    writeStoredPerspective(next);
  }, []);

  return {
    perspective: resolved.perspective,
    showSwitcher: faceMode === "all",
    selectPerspective,
  };
}
