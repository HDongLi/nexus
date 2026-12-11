import {
  Notice,
  SidebarBrand,
  SidebarFooter,
  SidebarItem,
  SidebarLabel,
  SidebarNav,
  ThemeToggle,
  cn,
  sidebarItemClass,
  type ToastItem,
} from "@nexus/ui-kit";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { ArrowUpRight } from "lucide-react";
import { useFaceMode } from "../lib/face-mode.ts";
import { useNavPerspective, type NavPerspective } from "../lib/nav-perspective.ts";
import { useCurrentUser } from "../lib/session.ts";
import { useAdministeredProjects } from "../lib/use-administered-projects.ts";
import { useJumpToDevWorkbench } from "../lib/use-bridge-status.ts";
import { AccountMenu } from "./account-menu.tsx";
import { BrandMark } from "./brand-mark.tsx";
import { DEV_NAV_GROUPS, PORTAL_NAV_GROUPS, type NavItem } from "./sidebar-nav-groups.ts";

const PERSPECTIVE_OPTIONS: ReadonlyArray<{ value: NavPerspective; label: string }> = [
  { value: "portal", label: "应用门户" },
  { value: "dev", label: "研发中枢" },
];

/**
 * 双视角分段切换器（2026-12-11 T-0124 设计 §3.3）：
 * 置于品牌栏下方、`<nav aria-label="主导航">` 外上方，避免污染主导航链接查询与窄屏抽屉自动收起；
 * 激活态使用细边框与卡片底色，严守 ADR-0004「按钮没有阴影」。
 */
function SidebarPerspectiveSwitcher({
  active,
  onSelect,
}: {
  active: NavPerspective;
  onSelect: (next: NavPerspective) => void;
}) {
  return (
    <div
      role="group"
      aria-label="导航视角"
      className="mx-2 mb-1 grid shrink-0 grid-cols-2 gap-1 rounded-control bg-fill p-1"
    >
      {PERSPECTIVE_OPTIONS.map((option) => {
        const selected = active === option.value;
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={selected}
            onClick={() => onSelect(option.value)}
            className={cn(
              "flex h-8 items-center justify-center rounded-control px-2 text-ui outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50",
              selected
                ? "border border-border bg-card font-medium text-foreground"
                : "border border-transparent text-ink-2 hover:text-foreground",
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

/** 导航里的一项：当 `to === "/apps"` 时显式传空 search，点击即可退出 `?open=` 沉浸舞台回到大厅网格。 */
function SidebarLink({
  to,
  label,
  icon: Icon,
  exact,
  badge: Badge,
  pathname,
}: NavItem & { pathname: string }) {
  const active = exact ? pathname === to : pathname.startsWith(to);
  const content = (
    <>
      <Icon />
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

/** 整个应用共用的侧栏：品牌与主题、双视角切换（all 模式）、主导航树、跨面跳转与账号菜单。 */
export function AppSidebar({ onNotice }: { onNotice: (toast: Omit<ToastItem, "id">) => void }) {
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const currentUser = useCurrentUser();
  const administered = useAdministeredProjects();
  const faceMode = useFaceMode();
  const bridgeJump = useJumpToDevWorkbench();
  const { perspective, showSwitcher, selectPerspective } = useNavPerspective(faceMode, pathname);

  const isAdmin = currentUser.data?.isAdmin ?? false;
  const canSeeProd =
    isAdmin || (perspective === "portal" && administered.hasAnyAdministeredProject);
  const groups = perspective === "portal" ? PORTAL_NAV_GROUPS : DEV_NAV_GROUPS;

  const handleSelectPerspective = (next: NavPerspective): void => {
    selectPerspective(next);
    if (next === "portal") {
      void navigate({ to: "/apps", search: {} });
    } else {
      void navigate({ to: "/dev" });
    }
  };

  return (
    <>
      <SidebarBrand>
        <BrandMark />
        <span className="text-body font-semibold tracking-tight">nexus</span>
        <ThemeToggle className="ml-auto" />
      </SidebarBrand>
      {showSwitcher ? (
        <SidebarPerspectiveSwitcher active={perspective} onSelect={handleSelectPerspective} />
      ) : null}
      <SidebarNav label="主导航">
        {groups.map((group) => {
          const visible = group.items.filter((item) =>
            item.projectAdminAllowed === true ? canSeeProd : !item.adminOnly || isAdmin,
          );
          if (visible.length === 0) return null;
          return (
            <div key={group.label} className="space-y-0.5">
              <SidebarLabel>{group.label}</SidebarLabel>
              {visible.map((item) => (
                <SidebarLink key={item.to} {...item} pathname={pathname} />
              ))}
            </div>
          );
        })}
      </SidebarNav>
      <SidebarFooter className="flex-col items-stretch gap-2">
        {bridgeJump.canJumpToDev ? (
          <SidebarItem
            disabled={bridgeJump.jumping}
            aria-busy={bridgeJump.jumping}
            onClick={() => void bridgeJump.jumpToDev()}
          >
            <ArrowUpRight />
            {bridgeJump.busy ? "正在前往工作台…" : "前往研发工作台"}
          </SidebarItem>
        ) : null}
        {bridgeJump.failure !== null ? (
          <Notice
            tone="error"
            title={bridgeJump.failure.title}
            requestId={bridgeJump.failure.requestId}
            className="break-words"
          >
            {bridgeJump.failure.detail}
          </Notice>
        ) : null}
        {currentUser.data !== undefined ? (
          <AccountMenu
            user={currentUser.data}
            onNotice={onNotice}
            canJumpToDev={bridgeJump.canJumpToDev}
            onJumpToDev={() => void bridgeJump.jumpToDev()}
          />
        ) : null}
      </SidebarFooter>
    </>
  );
}
