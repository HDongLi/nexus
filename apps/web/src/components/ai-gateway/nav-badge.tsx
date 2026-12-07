import { StatusBadge } from "@nexus/ui-kit";
import { overallHealthBadge } from "../../lib/ai-gateway.ts";
import { useAiGatewayHealth } from "../../lib/use-ai-gateway.ts";

/**
 * 侧栏「AI 网关」导航项右侧健康指示徽章（规格 GW-52，2026-12-07 W2-P5-FE）。
 * 仅在管理员侧栏项挂载时渲染并每 60 秒静默刷新 GET /api/v1/ai-gateway/health；
 * 非管理员不渲染该导航项，零管理请求发出。拉取失败保持中性状态，不画报错条、不臆断故障。
 */
export function AiGatewayNavBadge() {
  const health = useAiGatewayHealth();
  if (health.data?.ok !== true) {
    return (
      <span className="ml-auto" title="AI 网关状态暂不可用" aria-label="AI 网关状态暂不可用">
        <StatusBadge tone="neutral" />
      </span>
    );
  }
  const view = overallHealthBadge(health.data.data.health);
  return (
    <span className="ml-auto" title={view.title} aria-label={`AI 网关：${view.title}`}>
      <StatusBadge tone={view.tone}>{view.navLabel}</StatusBadge>
    </span>
  );
}
