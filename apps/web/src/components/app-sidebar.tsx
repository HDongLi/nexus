import {
  SidebarBrand,
  SidebarFooter,
  SidebarLabel,
  SidebarNav,
  ThemeToggle,
  cn,
  sidebarItemClass,
  type ToastItem,
} from "@nexus/ui-kit";
import { Link, useRouterState } from "@tanstack/react-router";
import { useFaceMode } from "../lib/face-mode.ts";
import { useCurrentUser } from "../lib/session.ts";
import { useAdministeredProjects } from "../lib/use-administered-projects.ts";
import { useJumpToDevWorkbench } from "../lib/use-bridge-status.ts";
import {
  isPortalStageOpen,
  resolveConsoleRole,
  resolveCrossWorkspaceLaunchers,
  resolveWorkspaceBrand,
  resolveWorkspaceShell,
} from "../lib/workspace-shell.ts";
import { AccountMenu } from "./account-menu.tsx";
import { BrandMark } from "./brand-mark.tsx";
import { resolveSidebarNavSections, type NavItem } from "./sidebar-nav-groups.ts";
import { SidebarWorkspaceLaunchers } from "./sidebar-workspace-launchers.tsx";

/** 导航里的一项：当 `to === "/apps"` 时显式传空 search，点击即可退出 `?open=` 沉浸舞台回到大厅网格。 */
function SidebarLink({
  to,
  label,
  icon: Icon,
  exact,
  badge: Badge,
  pathname,
}: NavItem & { pathname: string }) {
  const cleanPath = pathname === "/" ? "/" : pathname.replace(/\/+$/, "");
  const active = exact ? cleanPath === to : cleanPath === to || cleanPath.startsWith(`${to}/`);
  const content = (
    <>
      <Icon aria-hidden="true" />
      {label}
      {Badge !== undefined ? <Badge /> : null}
    </>
  );
  if (to === "/apps") {
    return (
      <Link to="/apps" search={{}} className={sidebarItemClass({ active })}>
        {content}
      </Link>
    );
  }
  return (
    <Link to={to} className={sidebarItemClass({ active })}>
      {content}
    </Link>
  );
}

/**
 * 三界面物理隔离侧栏（AP-12；2026-12-12 T-0131 设计 §1.3、§2.1–§2.4）：
 * 按 `(faceMode, pathname)` 无状态切换「应用门户」「开发者工作台」「平台/服务器控制台」三套独立壳层，
 * 按需懒挂载轮询角标（门户 0 角标、工作台 0 管理角标、非授权角色 0 越权请求），并提供 `_blank` 跨区新标签跳板。
 */
export function AppSidebar({ onNotice }: { onNotice: (toast: Omit<ToastItem, "id">) => void }) {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const openParam = useRouterState({
    select: (state) => {
      const raw = (state.location.search as Record<string, unknown>).open;
      return typeof raw === "string" ? raw : "";
    },
  });
  const currentUser = useCurrentUser();
  const administered = useAdministeredProjects();
  const faceMode = useFaceMode();
  const bridgeJump = useJumpToDevWorkbench();

  const isAdmin = currentUser.data?.isAdmin ?? false;
  const role = resolveConsoleRole(isAdmin, administered.hasAnyAdministeredProject);
  const shell = resolveWorkspaceShell(faceMode, pathname);
  const brand = resolveWorkspaceBrand(shell, faceMode);
  const portalStageOpen = isPortalStageOpen(pathname, openParam);
  const sections = resolveSidebarNavSections({ shell, faceMode, role, portalStageOpen });
  const launcherGroups = resolveCrossWorkspaceLaunchers({
    shell,
    faceMode,
    role,
    canJumpToDev: bridgeJump.canJumpToDev,
  });

  return (
    <>
      <SidebarBrand className="gap-2 px-3">
        <BrandMark />
        <span
          className={cn(
            "min-w-0 truncate font-semibold tracking-tight",
            shell === "portal" ? "text-body" : "text-ui",
          )}
        >
          {brand}
        </span>
        <ThemeToggle className="ml-auto shrink-0" />
      </SidebarBrand>

      <SidebarNav label="主导航">
        {sections.map((section, idx) => (
          <div key={section.label ?? `flat-${idx}`} className="space-y-0.5">
            {section.label !== null ? <SidebarLabel>{section.label}</SidebarLabel> : null}
            {section.items.map((item) => (
              <SidebarLink key={item.to} {...item} pathname={pathname} />
            ))}
          </div>
        ))}
      </SidebarNav>

      <SidebarWorkspaceLaunchers
        groups={launcherGroups}
        bridgeJumping={bridgeJump.jumping}
        bridgeBusy={bridgeJump.busy}
        activeTargetPath={bridgeJump.activeTargetPath}
        bridgeFailure={bridgeJump.failure}
        onBridgeJump={(targetPath) => void bridgeJump.jumpToDev(targetPath, { newTab: true })}
      />

      <SidebarFooter>
        {currentUser.data !== undefined ? (
          <AccountMenu
            user={currentUser.data}
            onNotice={onNotice}
            canJumpToDev={bridgeJump.canJumpToDev}
            onJumpToDev={() => void bridgeJump.jumpToDev("/dev", { newTab: true })}
          />
        ) : null}
      </SidebarFooter>
    </>
  );
}
