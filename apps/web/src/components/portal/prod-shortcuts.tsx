import { Link } from "@tanstack/react-router";
import { Database, Inbox, Settings, Users, UsersRound, type LucideIcon } from "lucide-react";

interface ShortcutItem {
  to: "/people" | "/groups" | "/feedback" | "/data-map" | "/settings";
  label: string;
  caption: string;
  icon: LucideIcon;
}

const PROD_SHORTCUTS: readonly ShortcutItem[] = [
  { to: "/people", label: "人员与并号", caption: "账号与 SSO 绑定", icon: Users },
  { to: "/groups", label: "用户组授权", caption: "配置工程可见范围", icon: UsersRound },
  { to: "/feedback", label: "意见分拣", caption: "处理用户意见反馈", icon: Inbox },
  { to: "/data-map", label: "数据地图", caption: "查看生产数据资产", icon: Database },
  { to: "/settings", label: "平台设置", caption: "助手与安检配置", icon: Settings },
];

/**
 * 生产管理台快捷管理导航栏（AP-14；设计 P2「生产管理台页」，2026-12-07 W2-P2-FE）。
 * 复用平台既有管理页面，不在 `/prod` 复制一套人员、用户组或意见分拣表单。
 */
export function ProdShortcuts() {
  return (
    <nav
      aria-label="生产管理快捷导航"
      className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5"
    >
      {PROD_SHORTCUTS.map((item) => {
        const Icon = item.icon;
        return (
          <Link
            key={item.to}
            to={item.to}
            className="flex items-start gap-2.5 rounded-card border border-border bg-card px-4 py-3 shadow-soft outline-none transition-colors hover:bg-fill focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <span className="mt-0.5 flex shrink-0 items-center text-ink-3 [&_svg]:size-4">
              <Icon aria-hidden="true" />
            </span>
            <span className="min-w-0">
              <span className="block truncate text-ui font-medium text-foreground">
                {item.label}
              </span>
              <span className="block truncate text-caption text-ink-3">{item.caption}</span>
            </span>
          </Link>
        );
      })}
    </nav>
  );
}
