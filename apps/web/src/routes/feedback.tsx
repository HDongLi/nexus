import { Button, PageBody, PageHeader } from "@nexus/ui-kit";
import { createFileRoute } from "@tanstack/react-router";
import { RefreshCw } from "lucide-react";
import { AdminRequired } from "../components/admin-required.tsx";
import { FeedbackCountsPanel, FeedbackPool } from "../components/feedback/feedback-pool.tsx";
import { useCurrentUser } from "../lib/session.ts";
import { useFeedbackPage } from "../lib/use-feedback.ts";

export const Route = createFileRoute("/feedback")({
  head: () => ({ meta: [{ title: "意见分拣 · nexus" }] }),
  component: FeedbackRoute,
});

/**
 * 意见分拣页 `/feedback`（设计 11「页面」，规格 FB-40，2026-12-03 T-0094）：管理员专用。
 * 管理员的闸在页面这一层，同人员页、设置页：非管理员给一张挡板卡，一条管理请求都不发——
 * 取数的钩子只给管理员挂载（useFeedbackPage 在 FeedbackPage 里），徽章也只挂在管理员才有的那个侧栏项上。
 * 「我是谁」在路由的闸里已经取好，这里只读缓存。
 */
function FeedbackRoute() {
  const me = useCurrentUser();
  if (me.data === undefined) {
    return (
      <>
        <PageHeader title="意见分拣" />
        <PageBody>
          <p className="text-ink-2">正在确认身份……</p>
        </PageBody>
      </>
    );
  }
  if (!me.data.isAdmin) return <AdminRequired title="意见分拣" />;
  return <FeedbackPage />;
}

/** 三块从上到下：计数、筛选与清单；点开一条看正文、时间线和四个动作，都在行里。 */
function FeedbackPage() {
  const model = useFeedbackPage();
  return (
    <>
      <PageHeader
        title="意见分拣"
        description="同事提的问题、想法和咨询：接受进队列、驳回，或追问一句"
        actions={
          <Button variant="ghost" size="icon-sm" aria-label="刷新" onClick={model.refresh}>
            <RefreshCw />
          </Button>
        }
      />
      <PageBody wide>
        <FeedbackCountsPanel model={model} />
        <FeedbackPool model={model} />
      </PageBody>
    </>
  );
}
