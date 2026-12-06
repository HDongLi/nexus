import { Button, PageBody, PageHeader } from "@nexus/ui-kit";
import { createFileRoute } from "@tanstack/react-router";
import { RefreshCw } from "lucide-react";
import { MyFeedbackForm } from "../components/my-feedback/my-feedback-form.tsx";
import { MyFeedbackList } from "../components/my-feedback/my-feedback-list.tsx";
import { useMyFeedbackPage } from "../lib/use-my-feedback.ts";

export const Route = createFileRoute("/my-feedback")({
  head: () => ({ meta: [{ title: "我的意见 · nexus" }] }),
  component: MyFeedbackPage,
});

/**
 * 用户侧意见页 `/my-feedback`（2026-12-06，生产面退场 P2b / R191，规格 FB-01..FB-15）：
 * 所有已登录用户（普通成员与管理员）均可访问。上方提交意见，下方查看自己提过的意见、
 * 点赞与公开处理记录、追加留言（追问中/完结/已驳回自动重开回待分拣）。
 */
function MyFeedbackPage() {
  const model = useMyFeedbackPage();
  return (
    <>
      <PageHeader
        title="我的意见"
        description="向有权限的工程提交问题、想法或咨询，跟进处理进展并补充留言"
        actions={
          <Button variant="ghost" size="icon-sm" aria-label="刷新" onClick={model.refresh}>
            <RefreshCw />
          </Button>
        }
      />
      <PageBody wide>
        <MyFeedbackForm model={model} />
        <MyFeedbackList model={model} />
      </PageBody>
    </>
  );
}
