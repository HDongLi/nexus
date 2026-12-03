import { PageBody, PageHeader } from "@nexus/ui-kit";
import { createFileRoute } from "@tanstack/react-router";
import { AdminRequired } from "../components/admin-required.tsx";
import { AssistantsPanel } from "../components/settings/assistants-panel.tsx";
import { InspectionPanel } from "../components/settings/inspection-panel.tsx";
import { useCurrentUser } from "../lib/session.ts";

export const Route = createFileRoute("/settings")({
  head: () => ({ meta: [{ title: "设置 · nexus" }] }),
  component: SettingsRoute,
});

/**
 * 设置页 `/settings`（设计 04b「页面」，2026-12-02 T-0069）：管理员专用，从上到下是几栏。
 * 两栏：「助手」在上（T-0069），「安检」在下（设计 12「页面」，2026-12-03 T-0096）。
 * 管理员的闸在页面这一层，同人员页：非管理员给一张挡板卡，管理请求一条都不发——取数的组件只给管理员挂载。
 * 「我是谁」在路由的闸里已经取好，这里只读缓存。
 */
function SettingsRoute() {
  const me = useCurrentUser();
  if (me.data === undefined) {
    return (
      <>
        <PageHeader title="设置" />
        <PageBody>
          <p className="text-ink-2">正在确认身份……</p>
        </PageBody>
      </>
    );
  }
  if (!me.data.isAdmin) return <AdminRequired title="设置" />;
  return <SettingsPage />;
}

function SettingsPage() {
  return (
    <>
      <PageHeader title="设置" description="平台的助手与安检" />
      <PageBody>
        <AssistantsPanel />
        <InspectionPanel />
      </PageBody>
    </>
  );
}
