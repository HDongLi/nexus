import {
  Activity,
  Blocks,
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
import type { ComponentType } from "react";
import { AiGatewayNavBadge } from "./ai-gateway/nav-badge.tsx";
import { CyberneticsNavBadge } from "./cybernetics/nav-badge.tsx";
import { FeedbackNavBadge } from "./feedback/nav-badge.tsx";
import { ReceiptNavBadge } from "./receipts/nav-badge.tsx";
import { StalkerNavBadge } from "./stalker/nav-badge.tsx";

export interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
  /** exact 为真的一项只在自己那一页亮；其余按前缀匹配详情页。 */
  exact: boolean;
  /** 仅系统管理员可见；非管理员不挂载该项及其右侧轮询徽章，确保零越权请求。 */
  adminOnly?: boolean;
  /** 系统管理员与有管辖工程的工程管理员均可见（跨视角通用：`/prod`、`/mcp-gateway`、`/agent-topology`）。 */
  projectAdminAllowed?: boolean;
  /** 项右侧的计数/健康徽章，仅在该项通过权限过滤实际渲染时挂载。 */
  badge?: ComponentType;
}

export interface NavGroup {
  label: string;
  items: readonly NavItem[];
}

/**
 * 应用门户导航树（AP-12；2026-12-11 T-0124 设计 §3.1）：
 * 用于 `faceMode === "prod"` 及 `all` 模式的「应用门户」视角。
 * - 普通用户见「应用大厅」「我的意见」；
 * - 工程管理员增见「生产管理台」；
 * - 系统管理员在左侧栏直接铺开全部门户与治理 9 项菜单，隐藏纯研发面条目。
 */
export const PORTAL_NAV_GROUPS: readonly NavGroup[] = [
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
      {
        to: "/ai-gateway",
        label: "AI 网关",
        icon: Network,
        exact: false,
        adminOnly: true,
        badge: AiGatewayNavBadge,
      },
      { to: "/settings", label: "设置", icon: Settings, exact: false, adminOnly: true },
    ],
  },
];

/**
 * 研发中枢导航树（AP-12；2026-12-11 T-0124 设计 §3.1）：
 * 用于 `faceMode === "dev"` 及 `all` 模式的「研发中枢」视角，彻底移除 `/apps`、`/my-feedback`、`/prod`。
 * 保留「开发」组名且首项为「工作台」；系统管理员另见「平台」治理组（8 项）。
 */
export const DEV_NAV_GROUPS: readonly NavGroup[] = [
  {
    label: "开发",
    items: [
      { to: "/dev", label: "工作台", icon: LayoutDashboard, exact: true },
      { to: "/stalker", label: "待我接球", icon: Radar, exact: false, badge: StalkerNavBadge },
      { to: "/literature", label: "文献馆", icon: BookOpen, exact: false },
      { to: "/projects", label: "工程", icon: FolderGit2, exact: false },
      { to: "/sessions", label: "会话", icon: MessagesSquare, exact: false },
      {
        to: "/mcp-gateway",
        label: "能力网关",
        icon: Blocks,
        exact: false,
        projectAdminAllowed: true,
      },
      { to: "/servers", label: "服务器", icon: Server, exact: false },
      { to: "/receipts", label: "回执", icon: MailCheck, exact: false, badge: ReceiptNavBadge },
    ],
  },
  {
    label: "平台",
    items: [
      {
        to: "/agent-topology",
        label: "组织拓扑",
        icon: Network,
        exact: false,
        projectAdminAllowed: true,
      },
      {
        to: "/cybernetics",
        label: "控制芯核",
        icon: Cpu,
        exact: false,
        adminOnly: true,
        badge: CyberneticsNavBadge,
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
      {
        to: "/ai-gateway",
        label: "AI 网关",
        icon: Network,
        exact: false,
        adminOnly: true,
        badge: AiGatewayNavBadge,
      },
      { to: "/settings", label: "设置", icon: Settings, exact: false, adminOnly: true },
      { to: "/", label: "系统状态", icon: Activity, exact: true, adminOnly: true },
    ],
  },
];
