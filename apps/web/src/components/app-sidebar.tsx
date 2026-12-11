import {
  Notice,
  SidebarBrand,
  SidebarFooter,
  SidebarItem,
  SidebarLabel,
  SidebarNav,
  sidebarItemClass,
  ThemeToggle,
  type ToastItem,
} from "@nexus/ui-kit";
import { Link, useRouterState } from "@tanstack/react-router";
import {
  Activity,
  ArrowUpRight,
  BookOpen,
  Cpu,
  Database,
  FolderGit2,
  Inbox,
  LayoutDashboard,
  LayoutGrid,
  MailCheck,
  MessageSquarePlus,
  MessagesSquare,
  Network,
  Radar,
  Server,
  Settings,
  SlidersHorizontal,
  Users,
  UsersRound,
  type LucideIcon,
} from "lucide-react";
import { type ComponentType } from "react";
import { AccountMenu } from "./account-menu.tsx";
import { AiGatewayNavBadge } from "./ai-gateway/nav-badge.tsx";
import { BrandMark } from "./brand-mark.tsx";
import { CyberneticsNavBadge } from "./cybernetics/nav-badge.tsx";
import { FeedbackNavBadge } from "./feedback/nav-badge.tsx";
import { ReceiptNavBadge } from "./receipts/nav-badge.tsx";
import { StalkerNavBadge } from "./stalker/nav-badge.tsx";
import { useFaceMode } from "../lib/face-mode.ts";
import { useCurrentUser } from "../lib/session.ts";
import { useAdministeredProjects } from "../lib/use-administered-projects.ts";
import { useJumpToDevWorkbench } from "../lib/use-bridge-status.ts";

interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
  /** exact 为真的一项只在自己那一页亮（首页是所有路径的前缀，必须逐字比）；其余的按前缀比：详情页也算在「工程」项里。 */
  exact: boolean;
  /**
   * 只有管理员看得到（「我是谁」里的 isAdmin）。管理动作的闸在后端接口层，前端只是不画入口；
   * 非管理员直接输地址，页面给「需要管理员」的挡板卡（规格 G-42）。
   */
  adminOnly?: boolean;
  /** 系统管理员与有管辖工程的工程管理员均可见（2026-12-10 T-0116：`/prod` 工程级生产治理）。 */
  projectAdminAllowed?: boolean;
  /**
   * 项右侧的徽章（2026-12-03 T-0094，设计 11 裁决 1）：旧的顶栏在新壳里没有对应物，计数徽章跟着导航项走。
   * 只在这一项画得出来时才挂载——adminOnly 的项非管理员根本没有，徽章里的取数也就不会发。
   */
  badge?: ComponentType;
}

interface NavGroup {
  label: string;
  items: readonly NavItem[];
}

/**
 * 全量 / 开发面导航（faceMode !== "prod"）：平台组含人人可见的应用大厅与我的意见、管理员可见的
 * 生产管理台/意见/设置；开发组保留全部研发与运维页（AP-12，2026-12-07 W2-P2-FE）。
 */
const ALL_NAV_GROUPS: readonly NavGroup[] = [
  {
    label: "平台",
    items: [
      { to: "/", label: "系统状态", icon: Activity, exact: true },
      // 应用大厅（AP-12、AP-13，2026-12-07 W2-P2-FE）：所有已登录用户可见。
      { to: "/apps", label: "应用大厅", icon: LayoutGrid, exact: true },
      // 用户侧意见页（2026-12-06，生产面退场 P2b / R191）：所有已登录用户可见，不设 adminOnly，也不挂后台轮询徽章。
      { to: "/my-feedback", label: "我的意见", icon: MessageSquarePlus, exact: true },
      // 生产管理台（AP-12、AP-14，2026-12-07 W2-P2-FE；2026-12-10 T-0116）：系统管理员与工程管理员可见。
      {
        to: "/prod",
        label: "生产管理台",
        icon: SlidersHorizontal,
        exact: true,
        projectAdminAllowed: true,
      },
      // 意见分拣（2026-12-03 T-0094，设计 11「页面」）：只有管理员看得到；项上带待分拣的计数徽章，60 秒一刷。
      {
        to: "/feedback",
        label: "意见",
        icon: Inbox,
        exact: true,
        adminOnly: true,
        badge: FeedbackNavBadge,
      },
      // 助手管理（2026-12-02 T-0069，设计 04b「页面」）：设置页管的是整个平台的助手，不属于哪一个工程，所以放「平台」组；只有管理员看得到。
      { to: "/settings", label: "设置", icon: Settings, exact: false, adminOnly: true },
      // AI 网关（GW-52，2026-12-07 W2-P5-FE）：仅管理员可见，右侧附 60 秒轮询健康徽章。
      {
        to: "/ai-gateway",
        label: "AI 网关",
        icon: Network,
        exact: false,
        adminOnly: true,
        badge: AiGatewayNavBadge,
      },
      // 控制芯核（2026-12-11 T-0122，设计 3B §5.1）：系统管理员专用，右侧附待确认路由切换单计数徽章。
      {
        to: "/cybernetics",
        label: "控制芯核",
        icon: Cpu,
        exact: false,
        adminOnly: true,
        badge: CyberneticsNavBadge,
      },
    ],
  },
  {
    label: "开发",
    items: [
      // Phase 2A D1（DW-02，2026-12-07）：开发工作台聚合入口，非 prod 模式下所有已登录用户可见。
      { to: "/dev", label: "工作台", icon: LayoutDashboard, exact: true },
      // Wave 3（2026-12-11 T-0122，设计 3B §5.1）：8×8 矩阵球权雷达与不可篡改案卷文献馆，仅在非 prod 面挂载。
      { to: "/stalker", label: "待我接球", icon: Radar, exact: false, badge: StalkerNavBadge },
      { to: "/literature", label: "文献馆", icon: BookOpen, exact: false },
      { to: "/projects", label: "工程", icon: FolderGit2, exact: false },
      // 第 4 片（2026-11-29）：会话总览与会话页挂在「开发」组下，详情页 /sessions/{projectId} 同亮。
      { to: "/sessions", label: "会话", icon: MessagesSquare, exact: false },
      // 第 6 片第一波（2026-11-30）：服务器页人人能开（规格 RL-65），不设 adminOnly；管理的闸在卡上。
      { to: "/servers", label: "服务器", icon: Server, exact: false },
      // 第 9 片（2026-12-06 T-0098，设计 13）：数据地图与回执收件箱，人人可见，不设 adminOnly；回执项带两栏未读之和徽章。
      { to: "/data-map", label: "数据地图", icon: Database, exact: false },
      { to: "/receipts", label: "回执", icon: MailCheck, exact: false, badge: ReceiptNavBadge },
      { to: "/people", label: "人员", icon: Users, exact: false, adminOnly: true },
      { to: "/groups", label: "用户组", icon: UsersRound, exact: false, adminOnly: true },
    ],
  },
];

/**
 * 生产面导航（faceMode === "prod"，AP-12，2026-12-07 W2-P2-FE）：
 * 仅展示生产面分组（「应用」与管理员专用「管理」），隐藏开发面专属菜单（工程/会话/服务器/回执/系统状态）。
 */
const PROD_NAV_GROUPS: readonly NavGroup[] = [
  {
    label: "应用",
    items: [
      { to: "/apps", label: "应用大厅", icon: LayoutGrid, exact: true },
      { to: "/my-feedback", label: "我的意见", icon: MessageSquarePlus, exact: true },
    ],
  },
  {
    label: "管理",
    items: [
      {
        to: "/prod",
        label: "生产管理台",
        icon: SlidersHorizontal,
        exact: true,
        projectAdminAllowed: true,
      },
      {
        to: "/feedback",
        label: "意见",
        icon: Inbox,
        exact: true,
        adminOnly: true,
        badge: FeedbackNavBadge,
      },
      { to: "/people", label: "人员", icon: Users, exact: false, adminOnly: true },
      { to: "/groups", label: "用户组", icon: UsersRound, exact: false, adminOnly: true },
      { to: "/data-map", label: "数据地图", icon: Database, exact: false, adminOnly: true },
      { to: "/settings", label: "设置", icon: Settings, exact: false, adminOnly: true },
      {
        to: "/ai-gateway",
        label: "AI 网关",
        icon: Network,
        exact: false,
        adminOnly: true,
        badge: AiGatewayNavBadge,
      },
    ],
  },
];

/** 导航里的一项：整条是一个链接，当前所在的这一项高亮；带徽章的项右侧画徽章。 */
function SidebarLink({ to, label, icon: Icon, exact, badge: Badge }: NavItem) {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const active = exact ? pathname === to : pathname.startsWith(to);
  return (
    <Link to={to} className={sidebarItemClass({ active })}>
      <Icon />
      {label}
      {Badge !== undefined ? <Badge /> : null}
    </Link>
  );
}

/** 整个应用共用的一条侧栏：标志和主题、导航、底下的当前用户。 */
export function AppSidebar({
  onNotice,
}: {
  /** 右下角的常显提示。侧栏里做的事（改口令）做成了，从这里告诉人。 */
  onNotice: (toast: Omit<ToastItem, "id">) => void;
}) {
  const currentUser = useCurrentUser();
  const administered = useAdministeredProjects();
  const faceMode = useFaceMode();
  const bridgeJump = useJumpToDevWorkbench();
  const isAdmin = currentUser.data?.isAdmin ?? false;
  const canSeeProd = isAdmin || (faceMode !== "dev" && administered.hasAnyAdministeredProject);
  const groups = faceMode === "prod" ? PROD_NAV_GROUPS : ALL_NAV_GROUPS;
  return (
    <>
      <SidebarBrand>
        <BrandMark />
        <span className="text-body font-semibold tracking-tight">nexus</span>
        <ThemeToggle className="ml-auto" />
      </SidebarBrand>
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
                <SidebarLink key={item.to} {...item} />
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
