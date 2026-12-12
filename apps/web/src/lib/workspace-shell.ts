import type { FaceMode } from "./face-mode.ts";

/**
 * 前端三界面物理隔离的无状态路由归属、品牌标识与跨工作区新标签跳板纯函数模型
 * （AP-12；2026-12-12 T-0131 设计 §1.3、§2.1–§2.4）。
 * 彻底移除 Wave 4 同栏双视角切换器与 localStorage 状态，确保同一张浏览器标签页同一时刻只戴一顶帽子。
 */
export type WorkspaceKind = "portal" | "workbench" | "console";
export type ConsoleRole = "systemAdmin" | "projectAdmin" | "regular";

const WORKBENCH_ROUTE_PREFIXES: readonly string[] = [
  "/dev",
  "/stalker",
  "/mcp-gateway",
  "/literature",
  "/sessions",
  "/receipts",
];

const CONSOLE_ROUTE_PREFIXES: readonly string[] = [
  "/prod",
  "/cybernetics",
  "/agent-topology",
  "/ontology",
  "/projects",
  "/servers",
  "/feedback",
  "/people",
  "/groups",
  "/data-map",
  "/ai-gateway",
  "/settings",
  "/system",
];

function normalizePathname(pathname: string): string {
  const trimmed = pathname.trim();
  if (trimmed === "" || trimmed === "/") return "/";
  return trimmed.replace(/\/+$/, "") || "/";
}

function matchesRoutePrefix(cleanPath: string, prefix: string): boolean {
  return cleanPath === prefix || cleanPath.startsWith(`${prefix}/`);
}

/** 根据系统管理员布尔值与是否管辖至少一个工程推导两级治理角色（设计 §2.4.1）。 */
export function resolveConsoleRole(
  isAdmin: boolean,
  hasAnyAdministeredProject: boolean,
): ConsoleRole {
  if (isAdmin) return "systemAdmin";
  if (hasAnyAdministeredProject) return "projectAdmin";
  return "regular";
}

/** 判定当前是否处于 `/apps?open=<projectId>` 壳内全幅沉浸舞台态（设计 §2.2.1）。 */
export function isPortalStageOpen(pathname: string, searchOpen: unknown): boolean {
  return (
    normalizePathname(pathname) === "/apps" &&
    typeof searchOpen === "string" &&
    searchOpen.trim() !== ""
  );
}

/**
 * 由 `(faceMode, pathname)` 无状态确定性推导当前激活界面壳层（设计 §1.3 全路由真值表）：
 * - 控制台路由在三面统一归入 `"console"`（`prod` 面由侧栏 `faces` 裁剪隐藏全部研发项）；
 * - 工作台 7 条路由在 `all`/`dev` 归入 `"workbench"`，在 `prod` 重定向过渡帧回退 `"portal"` 确保零轮询角标；
 * - 门户核心路由（`/apps`、`/my-feedback`）及个人令牌（`/access-tokens`）、根路径与未匹配 404：
 *   `all`/`prod` 留门户壳层 `"portal"`，纯 `dev` 面留工作台壳层 `"workbench"`。
 */
export function resolveWorkspaceShell(faceMode: FaceMode, pathname: string): WorkspaceKind {
  const clean = normalizePathname(pathname);
  for (const prefix of CONSOLE_ROUTE_PREFIXES) {
    if (matchesRoutePrefix(clean, prefix)) return "console";
  }
  for (const prefix of WORKBENCH_ROUTE_PREFIXES) {
    if (matchesRoutePrefix(clean, prefix)) {
      return faceMode === "prod" ? "portal" : "workbench";
    }
  }
  return faceMode === "dev" ? "workbench" : "portal";
}

/** 三界面壳层与部署面对应的侧栏品牌文案（设计 §2.1 品牌标识矩阵）。 */
export function resolveWorkspaceBrand(shell: WorkspaceKind, faceMode: FaceMode): string {
  if (shell === "portal") return "nexus";
  if (shell === "workbench") return "nexus · 开发者";
  return faceMode === "prod" ? "nexus · 服务器控制台" : "nexus · 平台控制台";
}

/** 研发平台控制台默认落点：系统管理员落 `/cybernetics`，非系统管理员的工程管理员落 `/projects`（设计 §2.2.3）。 */
export function resolveDevConsoleHomePath(isAdmin: boolean): "/cybernetics" | "/projects" {
  return isAdmin ? "/cybernetics" : "/projects";
}

export interface WorkspaceLauncherItem {
  readonly id: "workbench" | "dev-console" | "prod-console" | "portal";
  readonly label: "开发者工作台" | "开发者控制台" | "服务器控制台" | "应用门户";
  readonly targetPath: "/dev" | "/cybernetics" | "/projects" | "/prod" | "/apps";
  /** 为真时走 `POST /api/v1/bridge/sso-tickets` 同步手势跨面换票开新标签页；否则渲染同源 `_blank` 链接。 */
  readonly viaBridgeSso: boolean;
}

export interface WorkspaceLauncherGroup {
  readonly label: string | null;
  readonly items: readonly WorkspaceLauncherItem[];
}

export interface ResolveCrossWorkspaceLaunchersOptions {
  readonly shell: WorkspaceKind;
  readonly faceMode: FaceMode;
  readonly role: ConsoleRole;
  readonly canJumpToDev: boolean;
}

/** 按当前壳层、部署面、角色与跨面桥开关计算侧栏「工作区入口」新标签跳板分组（设计 §2.2.3、§2.3.2、§2.4.3）。 */
export function resolveCrossWorkspaceLaunchers({
  shell,
  faceMode,
  role,
  canJumpToDev,
}: ResolveCrossWorkspaceLaunchersOptions): readonly WorkspaceLauncherGroup[] {
  const isSystemAdmin = role === "systemAdmin";
  const hasAdminRole = role !== "regular";

  if (shell === "portal") {
    const groups: WorkspaceLauncherGroup[] = [];
    const canReachDev = faceMode === "all" || (faceMode === "prod" && canJumpToDev);
    if (canReachDev) {
      const viaBridgeSso = faceMode === "prod";
      const devItems: WorkspaceLauncherItem[] = [
        { id: "workbench", label: "开发者工作台", targetPath: "/dev", viaBridgeSso },
      ];
      if (hasAdminRole) {
        devItems.push({
          id: "dev-console",
          label: "开发者控制台",
          targetPath: resolveDevConsoleHomePath(isSystemAdmin),
          viaBridgeSso,
        });
      }
      groups.push({ label: "开发面", items: devItems });
    }
    if ((faceMode === "all" || faceMode === "prod") && hasAdminRole) {
      groups.push({
        label: "生产面",
        items: [
          { id: "prod-console", label: "服务器控制台", targetPath: "/prod", viaBridgeSso: false },
        ],
      });
    }
    return groups;
  }

  if (shell === "workbench") {
    const items: WorkspaceLauncherItem[] = [];
    if (faceMode !== "prod" && hasAdminRole) {
      items.push({
        id: "dev-console",
        label: "开发者控制台",
        targetPath: resolveDevConsoleHomePath(isSystemAdmin),
        viaBridgeSso: false,
      });
    }
    if (faceMode === "all") {
      items.push({ id: "portal", label: "应用门户", targetPath: "/apps", viaBridgeSso: false });
    }
    return items.length === 0 ? [] : [{ label: null, items }];
  }

  const items: WorkspaceLauncherItem[] = [];
  if (faceMode === "all" || faceMode === "prod") {
    items.push({ id: "portal", label: "应用门户", targetPath: "/apps", viaBridgeSso: false });
  }
  if (faceMode === "all" || faceMode === "dev") {
    items.push({ id: "workbench", label: "开发者工作台", targetPath: "/dev", viaBridgeSso: false });
  } else if (canJumpToDev) {
    items.push({ id: "workbench", label: "开发者工作台", targetPath: "/dev", viaBridgeSso: true });
  }
  return items.length === 0 ? [] : [{ label: null, items }];
}
