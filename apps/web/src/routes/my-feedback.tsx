import { Button, PageBody, PageHeader } from "@nexus/ui-kit";
import { createFileRoute } from "@tanstack/react-router";
import { RefreshCw } from "lucide-react";
import { MyFeedbackForm } from "../components/my-feedback/my-feedback-form.tsx";
import { MyFeedbackList } from "../components/my-feedback/my-feedback-list.tsx";
import { myFeedbackSearchFrom } from "../lib/portal.ts";
import { useMyFeedbackPage } from "../lib/use-my-feedback.ts";

export const Route = createFileRoute("/my-feedback")({
  // 承接应用大厅卡片「提意见」带入的 ?projectId=<projectId> 预选工程（AP-13 / R191，2026-12-07 W2-P2-FE）。
  validateSearch: (search: Record<string, unknown>) => myFeedbackSearchFrom(search),
  head: () => ({ meta: [{ title: "我的意见 · nexus" }] }),
  component: MyFeedbackPage,
});

/**
 * 用户侧意见页 `/my-feedback`（2026-12-06，生产面退场 P2b / R191，规格 FB-01..FB-15）：
 * 所有已登录用户（普通成员与管理员）均可访问。上方提交意见，下方查看自己提过的意见、
 * 点赞与公开处理记录、追加留言（追问中/完结/已驳回自动重开回待分拣）。
 */
function MyFeedbackPage() {
  const { projectId } = Route.useSearch();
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
        <MyFeedbackForm
          model={model}
          {...(projectId === undefined ? {} : { initialProjectId: projectId })}
        />
        <MyFeedbackList model={model} />
      </PageBody>
    </>
  );
}
