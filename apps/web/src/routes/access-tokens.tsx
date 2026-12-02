import { PageBody, PageHeader } from "@nexus/ui-kit";
import { createFileRoute } from "@tanstack/react-router";
import { AccessTokensPanel } from "../components/access-tokens/access-tokens-panel.tsx";

export const Route = createFileRoute("/access-tokens")({
  head: () => ({ meta: [{ title: "访问令牌 · nexus" }] }),
  component: AccessTokensRoute,
});

/**
 * 访问令牌页 `/access-tokens`（设计 07「页面」，规格 GA-33，2026-12-03 T-0075）：所有登录的人都进得来，
 * 每人只看到自己的令牌——管理员在这里也是普通人（规格 GA-25），所以不设管理员的闸。
 * 入口在账号菜单，和「修改口令」并列。
 * 不放在 `/settings` 下：那一页是管理员的平台设置（设计 04b），访问令牌是每个人的事，另起一条顶层路由，
 * 同 `/people`、`/servers` 的层级。登录的闸在根路由的 beforeLoad 里，这里不用再问「我是谁」。
 */
function AccessTokensRoute() {
  return (
    <>
      <PageHeader title="访问令牌" description="在自己电脑上克隆、推送时代替口令用" />
      <PageBody>
        <AccessTokensPanel />
      </PageBody>
    </>
  );
}
