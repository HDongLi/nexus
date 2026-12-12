import { ArrowLeft, LayoutGrid } from "lucide-react";
import { describe, expect, it } from "vitest";
import { AiGatewayNavBadge } from "../components/ai-gateway/nav-badge.tsx";
import { CyberneticsNavBadge } from "../components/cybernetics/nav-badge.tsx";
import { FeedbackNavBadge } from "../components/feedback/nav-badge.tsx";
import { resolveSidebarNavSections } from "../components/sidebar-nav-groups.ts";
import type { FaceMode } from "./face-mode.ts";
import {
  isPortalStageOpen,
  resolveConsoleRole,
  resolveCrossWorkspaceLaunchers,
  resolveDevConsoleHomePath,
  resolveWorkspaceBrand,
  resolveWorkspaceShell,
  type ConsoleRole,
  type WorkspaceKind,
} from "./workspace-shell.ts";

const ALL_FACES: readonly FaceMode[] = ["all", "prod", "dev"];
const ALL_SHELLS: readonly WorkspaceKind[] = ["portal", "workbench", "console"];
const ALL_ROLES: readonly ConsoleRole[] = ["systemAdmin", "projectAdmin", "regular"];
const ID = "11111111-1111-4111-8111-111111111111";

const PORTAL_AND_NEUTRAL_PATHS = [
  "/",
  "/apps",
  "/my-feedback",
  "/access-tokens",
  "/no-such-page",
  "/unknown/deep/path",
] as const;

const WORKBENCH_PATHS = [
  "/dev",
  "/stalker",
  "/mcp-gateway",
  "/literature",
  "/sessions",
  "/sessions/",
  `/sessions/${ID}`,
  "/receipts",
] as const;

const CONSOLE_PATHS = [
  "/prod",
  "/cybernetics",
  "/agent-topology",
  "/ontology",
  "/projects",
  "/projects/",
  `/projects/${ID}`,
  `/projects/${ID}/data`,
  `/projects/${ID}/docs`,
  `/projects/${ID}/queue`,
  "/servers",
  "/servers/",
  "/feedback",
  "/people",
  "/groups",
  "/groups/",
  `/groups/${ID}`,
  "/data-map",
  "/ai-gateway",
  "/settings",
  "/system",
] as const;

const ADMIN_ROUTE_SET = new Set<string>(CONSOLE_PATHS);

const launchers = (
  shell: WorkspaceKind,
  faceMode: FaceMode,
  role: ConsoleRole,
  canJumpToDev = false,
) => resolveCrossWorkspaceLaunchers({ shell, faceMode, role, canJumpToDev });

describe("workspace-shell 无状态三壳层路由与品牌分类器（设计 §1.3、§2.1）", () => {
  it("resolveConsoleRole、resolveDevConsoleHomePath 与 isPortalStageOpen 纯函数语义准确", () => {
    expect(resolveConsoleRole(true, false)).toBe("systemAdmin");
    expect(resolveConsoleRole(true, true)).toBe("systemAdmin");
    expect(resolveConsoleRole(false, true)).toBe("projectAdmin");
    expect(resolveConsoleRole(false, false)).toBe("regular");
    expect(resolveDevConsoleHomePath(true)).toBe("/cybernetics");
    expect(resolveDevConsoleHomePath(false)).toBe("/projects");

    expect(isPortalStageOpen("/apps", ID)).toBe(true);
    expect(isPortalStageOpen("/apps/", ` ${ID} `)).toBe(true);
    expect(isPortalStageOpen("/apps", "")).toBe(false);
    expect(isPortalStageOpen("/apps", "   ")).toBe(false);
    expect(isPortalStageOpen("/apps", undefined)).toBe(false);
    expect(isPortalStageOpen("/my-feedback", ID)).toBe(false);
  });

  it("三部署面（all / prod / dev）× 全站路由与 404 确定性映射至三套壳层", () => {
    for (const path of PORTAL_AND_NEUTRAL_PATHS) {
      expect(resolveWorkspaceShell("all", path), `all:${path}`).toBe("portal");
      expect(resolveWorkspaceShell("prod", path), `prod:${path}`).toBe("portal");
      expect(resolveWorkspaceShell("dev", path), `dev:${path}`).toBe("workbench");
    }
    for (const path of WORKBENCH_PATHS) {
      expect(resolveWorkspaceShell("all", path), `all:${path}`).toBe("workbench");
      expect(resolveWorkspaceShell("prod", path), `prod:${path}`).toBe("portal");
      expect(resolveWorkspaceShell("dev", path), `dev:${path}`).toBe("workbench");
    }
    for (const path of CONSOLE_PATHS) {
      expect(resolveWorkspaceShell("all", path), `all:${path}`).toBe("console");
      expect(resolveWorkspaceShell("prod", path), `prod:${path}`).toBe("console");
      expect(resolveWorkspaceShell("dev", path), `dev:${path}`).toBe("console");
    }
  });

  it("品牌标识矩阵：门户 nexus、工作台 nexus · 开发者、控制台按面区分平台与服务器", () => {
    expect(resolveWorkspaceBrand("portal", "all")).toBe("nexus");
    expect(resolveWorkspaceBrand("portal", "prod")).toBe("nexus");
    expect(resolveWorkspaceBrand("workbench", "all")).toBe("nexus · 开发者");
    expect(resolveWorkspaceBrand("workbench", "dev")).toBe("nexus · 开发者");
    expect(resolveWorkspaceBrand("console", "all")).toBe("nexus · 平台控制台");
    expect(resolveWorkspaceBrand("console", "dev")).toBe("nexus · 平台控制台");
    expect(resolveWorkspaceBrand("console", "prod")).toBe("nexus · 服务器控制台");
  });
});

describe("三套侧栏主导航裁剪、分组 ≤ 7 上限与零管理/零角标泄露不变量（设计 §2.2–§2.4）", () => {
  it("全矩阵扫描：任意面 × 壳层 × 角色 × 舞台态下每小节条目数严格 ≤ 7", () => {
    for (const faceMode of ALL_FACES) {
      for (const shell of ALL_SHELLS) {
        for (const role of ALL_ROLES) {
          for (const portalStageOpen of [false, true]) {
            const sections = resolveSidebarNavSections({ shell, faceMode, role, portalStageOpen });
            for (const section of sections) {
              expect(section.items.length).toBeGreaterThan(0);
              expect(section.items.length).toBeLessThanOrEqual(7);
            }
          }
        }
      }
    }
  });

  it("portal 壳层对全部角色固定 2 项、零管理项、零轮询角标，舞台态动态切换 ArrowLeft + 应用列表", () => {
    for (const faceMode of ["all", "prod"] as const) {
      for (const role of ALL_ROLES) {
        const hall = resolveSidebarNavSections({ shell: "portal", faceMode, role });
        expect(hall).toHaveLength(1);
        expect(hall[0]?.label).toBeNull();
        expect(hall[0]?.items.map((i) => [i.to, i.label])).toEqual([
          ["/apps", "应用大厅"],
          ["/my-feedback", "我的意见"],
        ]);
        expect(hall[0]?.items[0]?.icon).toBe(LayoutGrid);
        expect(
          hall[0]?.items.every((i) => i.badge === undefined && !ADMIN_ROUTE_SET.has(i.to)),
        ).toBe(true);

        const stage = resolveSidebarNavSections({
          shell: "portal",
          faceMode,
          role,
          portalStageOpen: true,
        });
        expect(stage[0]?.items.map((i) => [i.to, i.label])).toEqual([
          ["/apps", "应用列表"],
          ["/my-feedback", "我的意见"],
        ]);
        expect(stage[0]?.items[0]?.icon).toBe(ArrowLeft);
      }
    }
  });

  it("workbench 壳层最多 6 项纯开发协作入口，严禁泄露任何控制台路由或三大管理角标", () => {
    const forbidden = new Set<unknown>([CyberneticsNavBadge, FeedbackNavBadge, AiGatewayNavBadge]);
    for (const faceMode of ["all", "dev"] as const) {
      for (const role of ["systemAdmin", "projectAdmin"] as const) {
        const sections = resolveSidebarNavSections({ shell: "workbench", faceMode, role });
        expect(sections).toHaveLength(1);
        expect(sections[0]?.label).toBeNull();
        expect(sections[0]?.items.map((i) => i.label)).toEqual([
          "工作台",
          "待我接球",
          "能力网关",
          "文献馆",
          "会话",
          "回执",
        ]);
        expect(
          sections[0]?.items.some((i) => ADMIN_ROUTE_SET.has(i.to) || forbidden.has(i.badge)),
        ).toBe(false);
      }
      const regular = resolveSidebarNavSections({ shell: "workbench", faceMode, role: "regular" });
      expect(regular[0]?.items.map((i) => i.label)).toEqual([
        "工作台",
        "待我接球",
        "文献馆",
        "会话",
        "回执",
      ]);
    }
  });

  it("console 壳层严格命中设计 §2.4.2 三部署面 × 三角色真值表（单节省略小节标题，普通用户 0 项）", () => {
    const pick = (faceMode: FaceMode, role: ConsoleRole) =>
      resolveSidebarNavSections({ shell: "console", faceMode, role }).map((s) => ({
        label: s.label,
        items: s.items.map((i) => i.label),
      }));

    expect(pick("all", "systemAdmin")).toEqual([
      { label: "智能治理", items: ["控制芯核", "组织拓扑", "企业本体", "意见", "AI 网关", "设置"] },
      {
        label: "资源与身份",
        items: ["生产管理台", "工程", "服务器", "人员", "用户组", "数据地图", "系统状态"],
      },
    ]);
    expect(pick("all", "projectAdmin")).toEqual([
      { label: "智能治理", items: ["组织拓扑", "企业本体"] },
      { label: "资源与身份", items: ["生产管理台", "工程", "服务器"] },
    ]);
    expect(pick("prod", "systemAdmin")).toEqual([
      { label: "智能治理", items: ["意见", "AI 网关", "设置"] },
      { label: "资源与身份", items: ["生产管理台", "人员", "用户组", "数据地图"] },
    ]);
    expect(pick("prod", "projectAdmin")).toEqual([{ label: null, items: ["生产管理台"] }]);
    expect(pick("dev", "systemAdmin")).toEqual([
      { label: "智能治理", items: ["控制芯核", "组织拓扑", "企业本体", "意见", "AI 网关", "设置"] },
      { label: "资源与身份", items: ["工程", "服务器", "人员", "用户组", "数据地图", "系统状态"] },
    ]);
    expect(pick("dev", "projectAdmin")).toEqual([
      { label: "智能治理", items: ["组织拓扑", "企业本体"] },
      { label: "资源与身份", items: ["工程", "服务器"] },
    ]);
    for (const faceMode of ALL_FACES) expect(pick(faceMode, "regular")).toEqual([]);
  });
});

describe("resolveCrossWorkspaceLaunchers 跨工作区新标签跳板全矩阵（设计 §2.2.3、§2.3.2、§2.4.3）", () => {
  it("portal、workbench 与 console 跳板按部署面、角色与跨面桥精准分组及切换 viaBridgeSso", () => {
    expect(launchers("portal", "all", "systemAdmin")).toEqual([
      {
        label: "开发面",
        items: [
          { id: "workbench", label: "开发者工作台", targetPath: "/dev", viaBridgeSso: false },
          {
            id: "dev-console",
            label: "开发者控制台",
            targetPath: "/cybernetics",
            viaBridgeSso: false,
          },
        ],
      },
      {
        label: "生产面",
        items: [
          { id: "prod-console", label: "服务器控制台", targetPath: "/prod", viaBridgeSso: false },
        ],
      },
    ]);
    expect(launchers("portal", "prod", "projectAdmin", true)).toEqual([
      {
        label: "开发面",
        items: [
          { id: "workbench", label: "开发者工作台", targetPath: "/dev", viaBridgeSso: true },
          { id: "dev-console", label: "开发者控制台", targetPath: "/projects", viaBridgeSso: true },
        ],
      },
      {
        label: "生产面",
        items: [
          { id: "prod-console", label: "服务器控制台", targetPath: "/prod", viaBridgeSso: false },
        ],
      },
    ]);
    expect(launchers("portal", "prod", "regular", false)).toEqual([]);
    expect(launchers("workbench", "dev", "regular", false)).toEqual([]);
    expect(
      launchers("workbench", "all", "projectAdmin")[0]?.items.map((i) => [i.label, i.targetPath]),
    ).toEqual([
      ["开发者控制台", "/projects"],
      ["应用门户", "/apps"],
    ]);
    expect(launchers("console", "prod", "systemAdmin", true)[0]?.items).toEqual([
      { id: "portal", label: "应用门户", targetPath: "/apps", viaBridgeSso: false },
      { id: "workbench", label: "开发者工作台", targetPath: "/dev", viaBridgeSso: true },
    ]);
    expect(launchers("console", "dev", "systemAdmin")[0]?.items.map((i) => i.label)).toEqual([
      "开发者工作台",
    ]);
  });
});
