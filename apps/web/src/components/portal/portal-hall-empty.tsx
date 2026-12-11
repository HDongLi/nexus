import { Button, Notice, Panel, buttonClass } from "@nexus/ui-kit";
import { Link } from "@tanstack/react-router";
import type { Explanation } from "../../lib/failure.ts";

/** 应用大厅顶部提示条与空状态/筛选无结果卡片（2026-12-11 T-0124 拆出，保持 routes/apps.tsx ≤ 250 行）。 */
export function PortalHallNotices({
  bridgeFailure,
  showForbidden,
  onDismissForbidden,
  asUserPreview,
  onExitPreview,
  listFailure,
}: {
  bridgeFailure: Explanation | null;
  showForbidden: boolean;
  onDismissForbidden: () => void;
  asUserPreview: boolean;
  onExitPreview: () => void;
  listFailure: Explanation | null;
}) {
  return (
    <>
      {bridgeFailure !== null ? (
        <Notice tone="error" title={bridgeFailure.title} requestId={bridgeFailure.requestId}>
          {bridgeFailure.detail}
        </Notice>
      ) : null}

      {showForbidden ? (
        <Notice tone="info" title="没有访问权限">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>你没有访问那个应用的权限；如需使用请联系管理员授权。</span>
            <Button variant="ghost" size="sm" onClick={onDismissForbidden}>
              知道了
            </Button>
          </div>
        </Notice>
      ) : null}

      {asUserPreview ? (
        <Notice tone="info" title="当前正以普通用户视角预览托管应用">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>
              已写入同源普通用户视角预览标记，通过边缘代理打开托管应用时将以普通用户角色生效；对当前管理会话无影响。
            </span>
            <Button variant="secondary" size="sm" onClick={onExitPreview}>
              退出预览
            </Button>
          </div>
        </Notice>
      ) : null}

      {listFailure !== null ? (
        <Notice tone="error" title="应用清单拉取失败" requestId={listFailure.requestId}>
          {listFailure.detail}
        </Notice>
      ) : null}
    </>
  );
}

export function PortalNoAppsPanel({ canOpenProd }: { canOpenProd: boolean }) {
  return (
    <Panel>
      <div className="space-y-2 py-6 text-center">
        <p className="text-body font-medium text-foreground">还没有可用的应用</p>
        <p className="text-ui text-ink-2">
          {canOpenProd
            ? "工程完成部署并在生产管理台保持上架状态后会自动出现在这里，可前往生产管理台查看所辖工程。"
            : "当前还没有已上线且对你开放的应用。如需使用，请联系管理员将你加入对应访问名单。"}
        </p>
        {canOpenProd ? (
          <div className="pt-2">
            <Link to="/prod" className={buttonClass({ variant: "secondary", size: "sm" })}>
              前往生产管理台
            </Link>
          </div>
        ) : null}
      </div>
    </Panel>
  );
}

export function PortalFilteredEmptyPanel({ onClear }: { onClear: () => void }) {
  return (
    <Panel>
      <div className="space-y-2 py-6 text-center">
        <p className="text-body font-medium text-foreground">没有匹配当前筛选条件的应用</p>
        <p className="text-ui text-ink-2">请尝试更换搜索词或切回「全部」业务分组。</p>
        <div className="pt-2">
          <Button variant="secondary" size="sm" onClick={onClear}>
            清除筛选
          </Button>
        </div>
      </div>
    </Panel>
  );
}
