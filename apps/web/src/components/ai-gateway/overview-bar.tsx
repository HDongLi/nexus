import { CopyButton, InlineCode, Notice, Panel, StatusBadge } from "@nexus/ui-kit";
import { Activity } from "lucide-react";
import {
  gatewayAccessUrls,
  overallHealthBadge,
  providerProbeBadge,
  type AiGatewayHealth,
} from "../../lib/ai-gateway.ts";
import { formatLocalTime } from "../../lib/time.ts";
import type { FetchNotice } from "../../lib/use-ai-gateway.ts";

export interface OverviewBarProps {
  health: AiGatewayHealth | undefined;
  healthPending: boolean;
  healthFailure: FetchNotice | null;
}

/**
 * 顶部健康概览条与可折叠应用接入指引（规格 GW-53、GW-54，2026-12-07 W2-P5-FE）。
 * 接入指引仅基于当前浏览器来源拼出 /api/v1/ai-gateway/relay 与 /capabilities，绝不出现服务器路径或 .jsonl。
 */
export function OverviewBar({ health, healthPending, healthFailure }: OverviewBarProps) {
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  const { relayUrl, capabilitiesUrl } = gatewayAccessUrls(origin);
  const overall = health !== undefined ? overallHealthBadge(health) : null;

  return (
    <Panel title="健康概览与接入指引" icon={<Activity />} aria-label="AI 网关健康概览">
      <div className="space-y-4">
        {healthFailure !== null ? (
          <Notice
            tone="error"
            title={`健康状态拉取失败：${healthFailure.explanation.title}`}
            requestId={healthFailure.requestId}
          >
            {healthFailure.explanation.detail}
          </Notice>
        ) : null}

        {health === undefined ? (
          <p className="text-ui text-ink-2">
            {healthPending ? "正在读取健康快照……" : "健康状态暂不可用。"}
          </p>
        ) : (
          <div className="space-y-3">
            <div
              className="flex flex-wrap items-center gap-x-3 gap-y-2"
              role="group"
              aria-label="网关总体健康"
            >
              {overall !== null ? (
                <StatusBadge tone={overall.tone}>{overall.label}</StatusBadge>
              ) : null}
              <span className="text-ui text-ink-2">
                {health.totalProviders > 0
                  ? `已联通 ${String(health.okProviders)}/${String(health.totalProviders)} 家上游`
                  : overall?.title}
              </span>
              {health.checkedAt !== "" ? (
                <span className="text-caption tabular-nums text-ink-3">
                  上次巡检 {formatLocalTime(health.checkedAt)}
                </span>
              ) : null}
            </div>

            {health.probes.length > 0 ? (
              <ul className="flex flex-wrap gap-2" aria-label="上游巡检状态">
                {health.probes.map((probe) => {
                  const badge = providerProbeBadge(probe);
                  return (
                    <li
                      key={probe.providerId}
                      className="flex min-w-0 max-w-full flex-wrap items-center gap-2 rounded-control border border-border bg-fill px-3 py-1.5"
                    >
                      <span className="font-medium text-foreground">{probe.name}</span>
                      <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
                      {probe.latencyMs !== null ? (
                        <span className="text-caption tabular-nums text-ink-3">
                          {String(probe.latencyMs)} ms
                        </span>
                      ) : null}
                      {probe.reason !== "" ? (
                        <span className="text-caption text-ink-2 break-words">{probe.reason}</span>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            ) : null}
          </div>
        )}

        <details className="rounded-control border border-border bg-fill px-4 py-3">
          <summary className="cursor-pointer select-none font-medium text-foreground">
            应用接入指引
          </summary>
          <div className="mt-3 space-y-3 text-ui text-ink-2">
            <p>
              托管应用请求头携带 <InlineCode>Authorization: Bearer &lt;应用令牌&gt;</InlineCode>
              ，请求体 <InlineCode>model</InlineCode> 字段填写平台约定的能力名（如{" "}
              <InlineCode>text</InlineCode>、<InlineCode>vision</InlineCode>
              ）。切换底层模型只需在「模型路由」页签调整，无需修改应用代码。
            </p>
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-caption font-medium text-ink-3">
                  中继根地址（OpenAI 兼容）
                </span>
                <InlineCode className="max-w-full whitespace-normal break-all">
                  {relayUrl}
                </InlineCode>
                <CopyButton value={relayUrl} size="sm" label="复制中继地址" />
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-caption font-medium text-ink-3">能力探查地址</span>
                <InlineCode className="max-w-full whitespace-normal break-all">
                  {capabilitiesUrl}
                </InlineCode>
                <CopyButton value={capabilitiesUrl} size="sm" label="复制能力地址" />
              </div>
            </div>
          </div>
        </details>
      </div>
    </Panel>
  );
}
