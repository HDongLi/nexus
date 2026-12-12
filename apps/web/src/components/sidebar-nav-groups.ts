import {
  Activity,
  ArrowLeft,
  Blocks,
  BookOpen,
  Cpu,
  Database,
  FolderGit2,
  Inbox,
  LayoutDashboard,
  LayoutGrid,
  MailCheck,
  MessageSquareText,
  MessagesSquare,
  Network,
  Radar,
  Server,
  Settings,
  SlidersHorizontal,
  Users,
  UsersRound,
  Waypoints,
  type LucideIcon,
} from "lucide-react";
import type { ComponentType } from "react";
import type { FaceMode } from "../lib/face-mode.ts";
import type { ConsoleRole, WorkspaceKind } from "../lib/workspace-shell.ts";
import { AiGatewayNavBadge } from "./ai-gateway/nav-badge.tsx";
import { CyberneticsNavBadge } from "./cybernetics/nav-badge.tsx";
import { FeedbackNavBadge } from "./feedback/nav-badge.tsx";
import { ReceiptNavBadge } from "./receipts/nav-badge.tsx";
import { StalkerNavBadge } from "./stalker/nav-badge.tsx";

export interface NavItem {
  readonly to: string;
  readonly label: string;
  readonly icon: LucideIcon;
  /** exact 为真的一项只在自己那一页亮；其余按路径段前缀匹配详情页。 */
  readonly exact: boolean;
  /** 允许展示该项的部署面；缺省表示三面通用。 */
  readonly faces?: readonly FaceMode[];
  /** 最低可见角色；缺省为 `"regular"`。未通过过滤时不渲染亦不挂载轮询角标（零 403）。 */
  readonly minRole?: ConsoleRole;
  /** 项右侧的计数/健康徽章，仅在该项通过面与角色过滤实际渲染时懒挂载。 */
  readonly badge?: ComponentType;
}

export interface NavSection {
  /** 小节标题；`null` 表示单组扁平不画小节标题（设计 §2.2–§2.4）。 */
  readonly label: string | null;
  readonly items: readonly NavItem[];
}

const ROLE_RANK: Record<ConsoleRole, number> = {
  regular: 0,
  projectAdmin: 1,
  systemAdmin: 2,
};

function matchesNavItem(item: NavItem, faceMode: FaceMode, role: ConsoleRole): boolean {
  if (item.faces !== undefined && !item.faces.includes(faceMode)) return false;
  const required = item.minRole ?? "regular";
  return ROLE_RANK[role] >= ROLE_RANK[required];
}

/**
 * 界面一 · 应用门户主导航（AP-12；2026-12-12 T-0131 设计 §2.2.1）：
 * 对所有角色（含系统管理员）严格固定 2 项，零管理菜单、零轮询角标。
 * 处于 `/apps?open=<id>` 沉浸舞台时首项保持高亮并动态切换为 `ArrowLeft` + `应用列表` 一键退回大厅。
 */
export const PORTAL_HALL_NAV_ITEMS: readonly NavItem[] = [
  { to: "/apps", label: "应用大厅", icon: LayoutGrid, exact: true },
  { to: "/my-feedback", label: "我的意见", icon: MessageSquareText, exact: true },
];

export const PORTAL_STAGE_NAV_ITEMS: readonly NavItem[] = [
  { to: "/apps", label: "应用列表", icon: ArrowLeft, exact: true },
  { to: "/my-feedback", label: "我的意见", icon: MessageSquareText, exact: true },
];

/**
 * 界面二 · 开发者工作台主导航（2026-12-12 T-0131 设计 §2.3.1）：
 * 单组扁平最多 6 项纯研发协作入口，严禁挂载平台管理项及 `Cybernetics` / `Feedback` / `AiGateway` 角标。
 */
export const WORKBENCH_NAV_ITEMS: readonly NavItem[] = [
  { to: "/dev", label: "工作台", icon: LayoutDashboard, exact: true },
  { to: "/stalker", label: "待我接球", icon: Radar, exact: false, badge: StalkerNavBadge },
  {
    to: "/mcp-gateway",
    label: "能力网关",
    icon: Blocks,
    exact: false,
    minRole: "projectAdmin",
  },
  { to: "/literature", label: "文献馆", icon: BookOpen, exact: false },
  { to: "/sessions", label: "会话", icon: MessagesSquare, exact: false },
  { to: "/receipts", label: "回执", icon: MailCheck, exact: false, badge: ReceiptNavBadge },
];

/**
 * 界面三 · 平台 / 服务器控制台两小节主导航（2026-12-12 T-0131 设计 §2.4.1）：
 * 每小节严格 ≤ 7 项，按 `faceMode × ConsoleRole` 精准裁剪；仅剩 ≤ 1 个非空小节时省略小节标题。
 */
export const CONSOLE_NAV_GROUPS: readonly {
  readonly label: string;
  readonly items: readonly NavItem[];
}[] = [
  {
    label: "智能治理",
    items: [
      {
        to: "/cybernetics",
        label: "控制芯核",
        icon: Cpu,
        exact: false,
        faces: ["all", "dev"],
        minRole: "systemAdmin",
        badge: CyberneticsNavBadge,
      },
      {
        to: "/agent-topology",
        label: "组织拓扑",
        icon: Network,
        exact: false,
        faces: ["all", "dev"],
        minRole: "projectAdmin",
      },
      {
        to: "/ontology",
        label: "企业本体",
        icon: Waypoints,
        exact: false,
        faces: ["all", "dev"],
        minRole: "projectAdmin",
      },
      {
        to: "/feedback",
        label: "意见",
        icon: Inbox,
        exact: true,
        faces: ["all", "dev", "prod"],
        minRole: "systemAdmin",
        badge: FeedbackNavBadge,
      },
      {
        to: "/ai-gateway",
        label: "AI 网关",
        icon: Network,
        exact: false,
        faces: ["all", "dev", "prod"],
        minRole: "systemAdmin",
        badge: AiGatewayNavBadge,
      },
      {
        to: "/settings",
        label: "设置",
        icon: Settings,
        exact: false,
        faces: ["all", "dev", "prod"],
        minRole: "systemAdmin",
      },
    ],
  },
  {
    label: "资源与身份",
    items: [
      {
        to: "/prod",
        label: "生产管理台",
        icon: SlidersHorizontal,
        exact: true,
        faces: ["all", "prod"],
        minRole: "projectAdmin",
      },
      {
        to: "/projects",
        label: "工程",
        icon: FolderGit2,
        exact: false,
        faces: ["all", "dev"],
        minRole: "projectAdmin",
      },
      {
        to: "/servers",
        label: "服务器",
        icon: Server,
        exact: false,
        faces: ["all", "dev"],
        minRole: "projectAdmin",
      },
      {
        to: "/people",
        label: "人员",
        icon: Users,
        exact: false,
        faces: ["all", "dev", "prod"],
        minRole: "systemAdmin",
      },
      {
        to: "/groups",
        label: "用户组",
        icon: UsersRound,
        exact: false,
        faces: ["all", "dev", "prod"],
        minRole: "systemAdmin",
      },
      {
        to: "/data-map",
        label: "数据地图",
        icon: Database,
        exact: false,
        faces: ["all", "dev", "prod"],
        minRole: "systemAdmin",
      },
      {
        to: "/system",
        label: "系统状态",
        icon: Activity,
        exact: true,
        faces: ["all", "dev"],
        minRole: "systemAdmin",
      },
    ],
  },
];

export interface ResolveSidebarNavSectionsOptions {
  readonly shell: WorkspaceKind;
  readonly faceMode: FaceMode;
  readonly role: ConsoleRole;
  readonly portalStageOpen?: boolean;
}

/** 按当前壳层、部署面、角色与舞台状态派生 `<SidebarNav label="主导航">` 最终展示的小节清单。 */
export function resolveSidebarNavSections({
  shell,
  faceMode,
  role,
  portalStageOpen = false,
}: ResolveSidebarNavSectionsOptions): readonly NavSection[] {
  if (shell === "portal") {
    return [
      {
        label: null,
        items: portalStageOpen ? PORTAL_STAGE_NAV_ITEMS : PORTAL_HALL_NAV_ITEMS,
      },
    ];
  }

  if (shell === "workbench") {
    const items = WORKBENCH_NAV_ITEMS.filter((item) => matchesNavItem(item, faceMode, role));
    return items.length === 0 ? [] : [{ label: null, items }];
  }

  const nonEmpty: NavSection[] = [];
  for (const group of CONSOLE_NAV_GROUPS) {
    const items = group.items.filter((item) => matchesNavItem(item, faceMode, role));
    if (items.length > 0) {
      nonEmpty.push({ label: group.label, items });
    }
  }
  if (nonEmpty.length === 0) return [];
  if (nonEmpty.length === 1) {
    const first = nonEmpty[0];
    return first === undefined ? [] : [{ label: null, items: first.items }];
  }
  return nonEmpty;
}
