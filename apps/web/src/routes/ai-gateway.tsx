import { Button, ConfirmButton, Notice, PageBody, PageHeader } from "@nexus/ui-kit";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { AdminRequired } from "../components/admin-required.tsx";
import { AppsTab } from "../components/ai-gateway/apps-tab.tsx";
import { OverviewBar } from "../components/ai-gateway/overview-bar.tsx";
import { ProvidersTab } from "../components/ai-gateway/providers-tab.tsx";
import { RoutesTab } from "../components/ai-gateway/routes-tab.tsx";
import {
  AI_GATEWAY_TABS,
  DISABLE_GATEWAY_CONSEQUENCE,
  parseAiGatewayTab,
  type AiGatewayTab,
} from "../lib/ai-gateway.ts";
import { explainFailure, type Explanation } from "../lib/failure.ts";
import { useCurrentUser } from "../lib/session.ts";
import { useAiGatewayPage } from "../lib/use-ai-gateway.ts";

interface AiGatewaySearch {
  tab?: AiGatewayTab;
}

const TAB_LABELS: Readonly<Record<AiGatewayTab, string>> = {
  providers: "供应商",
  routes: "模型路由",
  apps: "应用与用量",
};

export const Route = createFileRoute("/ai-gateway")({
  validateSearch: (search: Record<string, unknown>): AiGatewaySearch => {
    if (
      typeof search.tab === "string" &&
      (AI_GATEWAY_TABS as readonly string[]).includes(search.tab)
    )
      return { tab: search.tab as AiGatewayTab };
    return {};
  },
  head: () => ({ meta: [{ title: "AI 网关 · nexus" }] }),
  component: AiGatewayRoute,
});

/**
 * AI 网关管理页 `/ai-gateway`（规格 GW-51..GW-55，设计 P5「管理界面设计」，2026-12-07 W2-P5-FE）。
 * 管理员闸位于路由壳层：非管理员直接渲染 AdminRequired，不挂载取数子组件，零管理请求发出。
 */
function AiGatewayRoute() {
  const me = useCurrentUser();
  if (me.data === undefined) {
    return (
      <>
        <PageHeader title="AI 网关" />
        <PageBody>
          <p className="text-ink-2">正在确认身份……</p>
        </PageBody>
      </>
    );
  }
  if (!me.data.isAdmin) return <AdminRequired title="AI 网关" />;
  return <AiGatewayPage />;
}

function AiGatewayPage() {
  const search = Route.useSearch();
  const navigate = useNavigate();
  const tab = parseAiGatewayTab(search.tab);
  const model = useAiGatewayPage();

  const [disableArmed, setDisableArmed] = useState(false);
  const [toggleBusy, setToggleBusy] = useState(false);
  const [toggleFailure, setToggleFailure] = useState<Explanation | null>(null);

  const enabled = model.config?.enabled;
  useEffect(() => {
    if (enabled !== true) setDisableArmed(false);
  }, [enabled]);

  const switchTab = (next: AiGatewayTab): void => {
    void navigate({ to: "/ai-gateway", search: { tab: next }, replace: true });
  };

  const toggleGateway = async (nextEnabled: boolean): Promise<void> => {
    if (toggleBusy) return;
    setDisableArmed(false);
    setToggleBusy(true);
    setToggleFailure(null);
    const res = await model.patchConfig({ enabled: nextEnabled });
    setToggleBusy(false);
    if (res !== null && !res.ok) setToggleFailure(explainFailure(res.failure, res.details));
  };

  const headerActions = (
    <>
      <Button variant="ghost" size="icon-sm" aria-label="刷新" onClick={model.refreshAll}>
        <RefreshCw />
      </Button>
      {enabled === true ? (
        <ConfirmButton
          variant="outline"
          size="sm"
          {...(disableArmed ? {} : { className: "border-destructive/40 text-destructive" })}
          disabled={toggleBusy}
          aria-busy={toggleBusy}
          confirmLabel="再点一次确认停用"
          confirmTitle={DISABLE_GATEWAY_CONSEQUENCE}
          onArm={() => setDisableArmed(true)}
          onReset={() => setDisableArmed(false)}
          onConfirm={() => void toggleGateway(false)}
        >
          停用网关
        </ConfirmButton>
      ) : enabled === false ? (
        <Button
          size="sm"
          disabled={toggleBusy}
          aria-busy={toggleBusy}
          onClick={() => void toggleGateway(true)}
        >
          {toggleBusy ? "正在启用…" : "启用网关"}
        </Button>
      ) : null}
    </>
  );

  return (
    <>
      <PageHeader
        title="AI 网关"
        description="应用持令牌、平台管钥匙与能力路由"
        actions={headerActions}
      />
      <PageBody wide>
        {disableArmed && enabled === true ? (
          <Notice tone="info" title="停用网关之前">
            {`${DISABLE_GATEWAY_CONSEQUENCE}。确认停用请再次点击右上角红色确认按钮。`}
          </Notice>
        ) : null}

        {toggleFailure !== null ? (
          <Notice
            tone="error"
            title={`切换总开关失败：${toggleFailure.title}`}
            requestId={toggleFailure.requestId}
          >
            {toggleFailure.detail}
          </Notice>
        ) : null}

        {model.configFailure !== null ? (
          <Notice
            tone="error"
            title={`总配置拉取失败：${model.configFailure.explanation.title}`}
            requestId={model.configFailure.requestId}
          >
            {model.configFailure.explanation.detail}
          </Notice>
        ) : null}

        <OverviewBar
          health={model.health}
          healthPending={model.healthPending}
          healthFailure={model.healthFailure}
        />

        <div
          className="flex flex-wrap items-center gap-2"
          role="tablist"
          aria-label="AI 网关管理分类"
        >
          {AI_GATEWAY_TABS.map((key) => {
            const active = tab === key;
            return (
              <Button
                key={key}
                role="tab"
                size="sm"
                aria-selected={active}
                variant={active ? "default" : "secondary"}
                onClick={() => switchTab(key)}
              >
                {TAB_LABELS[key]}
              </Button>
            );
          })}
        </div>

        <div role="tabpanel" aria-label={TAB_LABELS[tab]}>
          {tab === "providers" ? <ProvidersTab model={model} /> : null}
          {tab === "routes" ? <RoutesTab model={model} /> : null}
          {tab === "apps" ? <AppsTab routes={model.routesData?.routes ?? []} /> : null}
        </div>
      </PageBody>
    </>
  );
}
