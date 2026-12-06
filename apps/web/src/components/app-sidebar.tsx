import {
  SidebarBrand,
  SidebarFooter,
  SidebarLabel,
  SidebarNav,
  sidebarItemClass,
  ThemeToggle,
  type ToastItem,
} from "@nexus/ui-kit";
import { Link, useRouterState } from "@tanstack/react-router";
import {
  Activity,
  Database,
  FolderGit2,
  Inbox,
  MailCheck,
  MessageSquarePlus,
  MessagesSquare,
  Server,
  Settings,
  Users,
  UsersRound,
  type LucideIcon,
} from "lucide-react";
import { type ComponentType } from "react";
import { AccountMenu } from "./account-menu.tsx";
import { BrandMark } from "./brand-mark.tsx";
import { FeedbackNavBadge } from "./feedback/nav-badge.tsx";
import { ReceiptNavBadge } from "./receipts/nav-badge.tsx";
import { useCurrentUser } from "../lib/session.ts";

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
  /**
   * 项右侧的徽章（2026-12-03 T-0094，设计 11 裁决 1）：旧的顶栏在新壳里没有对应物，计数徽章跟着导航项走。
   * 只在这一项画得出来时才挂载——adminOnly 的项非管理员根本没有，徽章里的取数也就不会发。
   */
  badge?: ComponentType;
}

/**
 * 导航。平台一组放整个应用都要的页面；开发一组放开发面的业务页，往后第 4、5、6 片按组往里加，
 * 侧栏的样子不变。
 */
const NAV_GROUPS: { label: string; items: readonly NavItem[] }[] = [
  {
    label: "平台",
    items: [
      { to: "/", label: "系统状态", icon: Activity, exact: true },
      // 用户侧意见页（2026-12-06，生产面退场 P2b / R191）：所有已登录用户可见，不设 adminOnly，也不挂后台轮询徽章。
      { to: "/my-feedback", label: "我的意见", icon: MessageSquarePlus, exact: true },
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
    ],
  },
  {
    label: "开发",
    items: [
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
  const isAdmin = currentUser.data?.isAdmin ?? false;
  return (
    <>
      <SidebarBrand>
        <BrandMark />
        <span className="text-body font-semibold tracking-tight">nexus</span>
        <ThemeToggle className="ml-auto" />
      </SidebarBrand>
      <SidebarNav label="主导航">
        {NAV_GROUPS.map((group) => (
          <div key={group.label} className="space-y-0.5">
            <SidebarLabel>{group.label}</SidebarLabel>
            {group.items
              .filter((item) => !item.adminOnly || isAdmin)
              .map((item) => (
                <SidebarLink key={item.to} {...item} />
              ))}
          </div>
        ))}
      </SidebarNav>
      <SidebarFooter>
        {currentUser.data !== undefined ? (
          <AccountMenu user={currentUser.data} onNotice={onNotice} />
        ) : null}
      </SidebarFooter>
    </>
  );
}
