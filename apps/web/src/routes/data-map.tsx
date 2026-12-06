import { Button, Notice, PageBody, PageHeader, Panel } from "@nexus/ui-kit";
import { createFileRoute } from "@tanstack/react-router";
import { RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { ProjectCard } from "../components/data-map/project-card.tsx";
import { api, callApi } from "../lib/api.ts";
import { BACKUP_FOOTNOTE, DATA_MAP_POLL_MS, type DataMapResponse } from "../lib/data-map.ts";
import { explainFailure, type Explanation } from "../lib/failure.ts";
import { useExpireSession } from "../lib/session.ts";
import { formatLocalTime } from "../lib/time.ts";
import { useEndpoint } from "../lib/use-endpoint.ts";

export const Route = createFileRoute("/data-map")({
  head: () => ({ meta: [{ title: "数据地图 · nexus" }] }),
  component: DataMapPage,
});

/**
 * 数据地图页 `/data-map`（设计 13「数据地图页」，规格 DM-60 到 DM-64，2026-12-06 T-0098）。
 * 人人可见（按工程与服务器可见性过滤）；每 15 秒轮询一次读接口；「重新量」点一下发 POST 202，
 * 不做别的。后续某次拉取失败常显「拉取失败」，已经画出来的卡不清、不冒充空清单（DM-63）。
 */
function DataMapPage() {
  const expire = useExpireSession();
  const query = useEndpoint(["data-map"], () => api.GET("/api/v1/data-map"), DATA_MAP_POLL_MS);

  // 保留最近一次取到的地图：后续某拍拉取失败时照旧画着已有卡，不清空（DM-63）。
  const [lastGood, setLastGood] = useState<DataMapResponse | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailure, setRefreshFailure] = useState<Explanation | null>(null);

  const data = query.data;
  useEffect(() => {
    if (data?.ok === true) setLastGood(data.data);
  }, [data]);

  const displayed = data?.ok === true ? data.data : lastGood;
  const readFailure =
    data !== undefined && !data.ok ? explainFailure(data.failure, data.details) : null;

  const triggerRefresh = async (): Promise<void> => {
    if (refreshing) return;
    setRefreshing(true);
    setRefreshFailure(null);
    const result = await callApi(() => api.POST("/api/v1/data-map/refresh"));
    setRefreshing(false);
    if (!result.ok) {
      if (result.failure.code === "auth_required") {
        expire();
        return;
      }
      setRefreshFailure(explainFailure(result.failure, result.details));
    }
  };

  const overviewLine =
    displayed === null
      ? undefined
      : displayed.generatedAt !== ""
        ? `量于 ${formatLocalTime(displayed.generatedAt)}`
        : "还没有量过";

  return (
    <>
      <PageHeader
        title="数据地图"
        description={overviewLine}
        actions={
          <Button
            variant="secondary"
            disabled={refreshing}
            aria-busy={refreshing}
            onClick={() => void triggerRefresh()}
          >
            <RefreshCw />
            {refreshing ? "正在发起…" : "重新量"}
          </Button>
        }
      />
      <PageBody wide>
        {refreshFailure !== null ? (
          <Notice
            tone="error"
            title={`重新量没有成：${refreshFailure.title}`}
            requestId={refreshFailure.requestId}
          >
            {refreshFailure.detail}
          </Notice>
        ) : null}

        {readFailure !== null && displayed !== null ? (
          <Notice tone="error" title="拉取失败" requestId={readFailure.requestId}>
            {readFailure.detail}
          </Notice>
        ) : null}

        {readFailure !== null && displayed === null ? (
          <Panel>
            <Notice tone="error" title="数据地图拉取失败" requestId={readFailure.requestId}>
              {readFailure.detail}
            </Notice>
            <div className="mt-4">
              <Button variant="secondary" onClick={() => void query.refetch()}>
                重试
              </Button>
            </div>
          </Panel>
        ) : null}

        {displayed === null && readFailure === null ? (
          <Panel>
            <p className="text-ink-2">正在取……</p>
          </Panel>
        ) : null}

        {displayed !== null && displayed.projects.length === 0 ? (
          <Panel>
            <p className="text-ink-2">还没有看得见的工程。</p>
          </Panel>
        ) : null}

        {displayed !== null && displayed.projects.length > 0 ? (
          <div className="space-y-4">
            {displayed.projects.map((project) => (
              <ProjectCard key={project.projectId} project={project} />
            ))}
          </div>
        ) : null}

        <p className="pt-2 text-caption text-ink-3">{BACKUP_FOOTNOTE}</p>
      </PageBody>
    </>
  );
}
