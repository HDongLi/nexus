import { Button, Notice, PageBody, PageHeader, Panel, SelectInput, Switch } from "@nexus/ui-kit";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { RefreshCw } from "lucide-react";
import { MarkovSummaryBar } from "../components/stalker/markov-summary-bar.tsx";
import { StalkerCard } from "../components/stalker/stalker-card.tsx";
import { StalkerStepsDrawer } from "../components/stalker/stalker-steps-drawer.tsx";
import { faceModeQuery, useFaceMode } from "../lib/face-mode.ts";
import { displayNameOf } from "../lib/projects.ts";
import type { StalkerViewTab } from "../lib/stalker.ts";
import { useStalkerPage } from "../lib/use-stalker.ts";

/**
 * 待我接球路由 `/stalker`（2026-12-11 T-0122，设计 3B §5.1–§5.2）：
 * `beforeLoad` + 首行 `return null` 双重守卫确保 `prod` 面零研发治理请求。
 */
export const Route = createFileRoute("/stalker")({
  beforeLoad: async ({ context }) => {
    const mode = await context.queryClient.ensureQueryData(faceModeQuery);
    if (mode === "prod") throw redirect({ to: "/apps", replace: true });
  },
  head: () => ({ meta: [{ title: "待我接球 · nexus" }] }),
  component: StalkerRoute,
});

function StalkerRoute() {
  const faceMode = useFaceMode();
  if (faceMode === "prod") return null;
  return <StalkerPage />;
}

function StalkerPage() {
  const model = useStalkerPage();
  const myBallCount = model.counts?.myBall ?? 0;
  const overdueCount = model.counts?.overdue ?? 0;

  const tabs: ReadonlyArray<{ id: StalkerViewTab; label: string }> = [
    { id: "my-ball", label: `待我接球 (${String(myBallCount + overdueCount)})` },
    { id: "overdue", label: `超期悬空榜 (${String(overdueCount)})` },
    { id: "items", label: "工程在途总览" },
  ];

  const emptyMessage =
    model.tab === "my-ball"
      ? "当前没有需要您接球处理的在途事项。"
      : model.tab === "overdue"
        ? "当前没有处于超期违约态的悬空事项。"
        : "当前筛选条件下没有匹配的事项记录。";

  return (
    <>
      <PageHeader
        title="待我接球"
        description="8×8 受守卫言行步球权雷达、死线违约吹哨与吸收马尔可夫实证可预测性基线"
        actions={
          <Button variant="ghost" size="icon-sm" aria-label="刷新" onClick={model.refresh}>
            <RefreshCw />
          </Button>
        }
      />

      <PageBody wide>
        <MarkovSummaryBar
          metrics={model.metrics}
          breachCounts={model.breachCounts}
          pending={model.metricsPending}
          failure={model.metricsFailure}
        />

        <Panel>
          <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
            <div
              role="tablist"
              aria-label="事项球权视图切换"
              className="flex flex-wrap items-center gap-2"
            >
              {tabs.map((item) => {
                const selected = model.tab === item.id;
                return (
                  <Button
                    key={item.id}
                    role="tab"
                    aria-selected={selected}
                    variant={selected ? "default" : "secondary"}
                    size="sm"
                    onClick={() => model.setTab(item.id)}
                  >
                    {item.label}
                  </Button>
                );
              })}
            </div>

            <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
              <div className="w-full sm:w-56">
                <SelectInput
                  label="工程筛选"
                  value={model.projectId}
                  onChange={(e) => model.setProjectId(e.target.value)}
                >
                  <option value="">全部可见工程</option>
                  {model.projects.map((proj) => (
                    <option key={proj.id} value={proj.id}>
                      {displayNameOf(proj)}
                    </option>
                  ))}
                </SelectInput>
              </div>
              {model.tab === "items" ? (
                <div className="pb-1">
                  <Switch
                    label="仅显示未封存事项"
                    checked={model.activeOnly}
                    onCheckedChange={model.setActiveOnly}
                  />
                </div>
              ) : null}
            </div>
          </div>
        </Panel>

        {model.listFailure !== null ? (
          <Notice
            tone="error"
            title={`事项清单拉取失败：${model.listFailure.title}`}
            requestId={model.listFailure.requestId}
          >
            {model.listFailure.detail}
          </Notice>
        ) : null}

        {model.pending ? (
          <Panel>
            <p className="text-ink-2">正在加载在途事项清单……</p>
          </Panel>
        ) : null}

        {model.items !== undefined && model.items.length === 0 ? (
          <Panel>
            <p className="py-6 text-center text-ink-2">{emptyMessage}</p>
          </Panel>
        ) : null}

        {model.items !== undefined && model.items.length > 0 ? (
          <ul aria-label="在途事项清单" className="space-y-3">
            {model.items.map((item) => (
              <StalkerCard
                key={item.id}
                item={item}
                projectName={
                  item.projectId !== null ? model.projectNames.get(item.projectId) : undefined
                }
                isSystemAdmin={model.isSystemAdmin}
                onOpenTrajectory={model.openDrawer}
              />
            ))}
          </ul>
        ) : null}
      </PageBody>

      {model.drawerItemId !== null ? (
        <StalkerStepsDrawer
          item={model.detailItem}
          steps={model.detailSteps}
          parent={model.detailParent}
          subitems={model.detailSubitems}
          pending={model.detailPending}
          failure={model.detailFailure}
          onSelectItem={model.openDrawer}
          onCreateSubitem={model.createSubitem}
          onSettleSubitem={model.settleSubitem}
          onClose={model.closeDrawer}
        />
      ) : null}
    </>
  );
}
