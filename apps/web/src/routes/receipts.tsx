import { PageBody, PageHeader } from "@nexus/ui-kit";
import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useMemo, useRef } from "react";
import { ReceiptColumn } from "../components/receipts/receipt-column.tsx";
import { api, callApi } from "../lib/api.ts";
import type { Session, SessionList } from "../lib/sessions.ts";
import { useEndpoint, useOutcomes, type OutcomeQuery } from "../lib/use-endpoint.ts";
import { useReceiptInbox } from "../lib/use-receipt-inbox.ts";

export const Route = createFileRoute("/receipts")({
  head: () => ({ meta: [{ title: "回执 · nexus" }] }),
  component: ReceiptsPage,
});

/**
 * 回执收件箱页 `/receipts`（设计 13「回执收件箱」，规格 A-80 到 A-90，2026-12-06 T-0098）。
 * 两栏：「完工报告」（audience=user）和「给平台的」（audience=platform），窄于 768 像素上下排。
 * 工程名从工程清单对（已删除的工程由 A-83 识别为「工程已删除」）；沙盒任务名经对应工程的会话清单对，
 * 新到的回执带了清单里还没有的 sessionId 时重取那一个工程的会话清单（设计 13 裁决 8）。
 */
function ReceiptsPage() {
  const { user, platform, markAllRead, refresh } = useReceiptInbox();

  // 打开页面时同步拉一次最新回执（已有数据会保留，仅追增新序号）和工程清单。
  useEffect(() => {
    refresh();
  }, [refresh]);

  const projects = useEndpoint(["projects", "list"], () => api.GET("/api/v1/projects"));
  const projectList = projects.data?.ok === true ? projects.data.data.projects : undefined;
  const visibleProjectIds = useMemo(() => {
    const set = new Set<string>();
    if (projectList !== undefined) for (const item of projectList) set.add(item.id);
    return set;
  }, [projectList]);

  // 收集两栏里带 sandboxId 且工程还存在的不同工程编号：只对这些工程取会话清单（已删工程不发 404 请求）。
  const sandboxReceipts = useMemo(
    () =>
      [...user.items, ...platform.items].filter(
        (receipt) => receipt.sandboxId !== null && visibleProjectIds.has(receipt.projectId),
      ),
    [user.items, platform.items, visibleProjectIds],
  );

  const sandboxProjectIds = useMemo(() => {
    const ids = new Set<string>();
    for (const receipt of sandboxReceipts) ids.add(receipt.projectId);
    return [...ids].sort();
  }, [sandboxReceipts]);

  const sessionQueries = useMemo<OutcomeQuery<SessionList>[]>(
    () =>
      sandboxProjectIds.map((projectId) => ({
        key: ["receipts", "sessions", projectId],
        fetch: () =>
          callApi(() =>
            api.GET("/api/v1/projects/{projectId}/sessions", {
              params: { path: { projectId } },
            }),
          ),
      })),
    [sandboxProjectIds],
  );
  const sessionResults = useOutcomes(sessionQueries);

  const sessionsByProject = useMemo(() => {
    const map = new Map<string, readonly Session[]>();
    for (let index = 0; index < sandboxProjectIds.length; index++) {
      const projectId = sandboxProjectIds[index];
      const result = sessionResults[index]?.data;
      if (projectId !== undefined && result?.ok === true) {
        map.set(projectId, result.data.sessions);
      }
    }
    return map;
  }, [sandboxProjectIds, sessionResults]);

  // 设计 13：新来的回执里带了会话清单里还没有的 sessionId 时，重取那一个工程的会话清单一次；
  // 已废弃的沙盒本来就不在会话清单里（A-76/A-77），按「工程:会话」记一次避免反复重取。
  const triedSessionsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    for (let index = 0; index < sandboxProjectIds.length; index++) {
      const projectId = sandboxProjectIds[index];
      const query = sessionResults[index];
      if (projectId === undefined || query === undefined || query.isFetching) continue;
      if (query.data?.ok !== true) continue;
      const known = new Set(query.data.data.sessions.map((session) => session.id));
      let shouldRefetch = false;
      for (const receipt of sandboxReceipts) {
        if (receipt.projectId !== projectId || known.has(receipt.sessionId)) continue;
        const key = `${projectId}:${receipt.sessionId}`;
        if (!triedSessionsRef.current.has(key)) {
          triedSessionsRef.current.add(key);
          shouldRefetch = true;
        }
      }
      if (shouldRefetch) void query.refetch();
    }
  }, [sandboxProjectIds, sandboxReceipts, sessionResults]);

  return (
    <>
      <PageHeader title="回执" description="完工报告与给平台的回执，已读位置只记在本机浏览器" />
      <PageBody wide>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <ReceiptColumn
            title="完工报告"
            label="完工报告"
            column={user}
            projects={projectList}
            sessionsByProject={sessionsByProject}
            onMarkAllRead={() => markAllRead("user")}
          />
          <ReceiptColumn
            title="给平台的"
            label="给平台的"
            column={platform}
            projects={projectList}
            sessionsByProject={sessionsByProject}
            onMarkAllRead={() => markAllRead("platform")}
          />
        </div>
      </PageBody>
    </>
  );
}
