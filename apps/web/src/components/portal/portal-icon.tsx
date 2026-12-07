import { ItemAvatar, cn } from "@nexus/ui-kit";
import {
  AppWindow,
  BarChart3,
  BookOpen,
  Box,
  Briefcase,
  Calculator,
  ClipboardList,
  Database,
  FileText,
  Folder,
  Globe,
  Layers,
  LayoutGrid,
  Shield,
  Sparkles,
  Terminal,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { portalAvatarLetter } from "../../lib/portal.ts";

/**
 * 封闭的线性 Lucide 图标静态映射（设计 P2「契约」与「应用大厅页」；ADR 0004 线性图标 20px）。
 * 键集合与后端 modules/portal/rules.ts 的 ALLOWED_ICONS 一一对应，不接受任意动态图标名。
 */
const PORTAL_ICON_MAP: Readonly<Record<string, LucideIcon>> = {
  "app-window": AppWindow,
  "bar-chart-3": BarChart3,
  "book-open": BookOpen,
  box: Box,
  briefcase: Briefcase,
  calculator: Calculator,
  "clipboard-list": ClipboardList,
  database: Database,
  "file-text": FileText,
  folder: Folder,
  globe: Globe,
  layers: Layers,
  "layout-grid": LayoutGrid,
  shield: Shield,
  sparkles: Sparkles,
  terminal: Terminal,
  wrench: Wrench,
};

/** 渲染应用大厅 / 管理台的应用图标；未配置自定义图标或不在白名单内时回退工程头像字圆章（AP-13）。 */
export function PortalIcon({
  icon,
  avatar,
  displayName,
  slug,
  className,
}: {
  icon: string;
  avatar: string;
  displayName: string;
  slug: string;
  className?: string;
}) {
  const Icon = icon !== "" ? PORTAL_ICON_MAP[icon] : undefined;
  if (Icon === undefined) {
    return (
      <ItemAvatar
        letter={portalAvatarLetter({ avatar, displayName, slug })}
        {...(className === undefined ? {} : { className })}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex size-9 shrink-0 select-none items-center justify-center rounded-full bg-fill-strong text-foreground",
        className,
      )}
    >
      <Icon className="size-5" />
    </span>
  );
}
