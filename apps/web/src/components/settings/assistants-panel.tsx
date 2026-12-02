import { Button, ItemList, Notice, Panel } from "@nexus/ui-kit";
import { useQueryClient } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useState } from "react";
import { api, type Outcome } from "../../lib/api.ts";
import {
  assistantConfigsKey,
  upsertAssistant,
  withDefault,
  type AssistantConfig,
  type AssistantConfigList,
} from "../../lib/assistants.ts";
import { explainFailure, type Explanation } from "../../lib/failure.ts";
import { useExpireSession } from "../../lib/session.ts";
import { useEndpoint } from "../../lib/use-endpoint.ts";
import { AssistantDialog } from "./assistant-dialog.tsx";
import { AssistantRow } from "./assistant-row.tsx";

/** 栏头的一句说明（设计 04b「页面」）。 */
export const PANEL_DESCRIPTION = "会话和沙盒用这些助手干活。改了只影响之后启动的会话。";
/** 空清单如实说（设计 04b「页面」）：不显示成「加载中」。 */
export const EMPTY_TEXT = "还没有助手。登记一个，或者在启动配置里给一份、重启后自动灌进来。";

/**
 * 设置页的「助手」一栏（设计 04b「页面」，2026-12-02 T-0069）：栏头一句说明和主按钮「登记助手」，
 * 下面每条助手一行。只有管理员才挂载它（路由那一层给非管理员挡板卡），管理请求都住在这里和行里。
 * 取数走管理员的清单 GET /api/v1/assistants/config：进页面取一次，不轮询（助手表没有别人在改）；
 * 改完刷新——先把接口回的那条换进缓存让界面立刻跟上，再作废重取，次序和「此刻能不能用」以服务器为准。
 */
export function AssistantsPanel() {
  const queryClient = useQueryClient();
  const list = useEndpoint(assistantConfigsKey, () => api.GET("/api/v1/assistants/config"));
  const expire = useExpireSession();
  const [createOpen, setCreateOpen] = useState(false);

  const writeList = (update: (assistants: AssistantConfig[]) => AssistantConfig[]): void => {
    queryClient.setQueryData<Outcome<AssistantConfigList>>(assistantConfigsKey, (old) => {
      if (old === undefined || !old.ok) return old;
      return { ok: true, data: { assistants: update(old.data.assistants) } };
    });
  };
  const refresh = (): void => {
    void queryClient.invalidateQueries({ queryKey: assistantConfigsKey });
  };

  /** 登记存成了：关对话框，清单里立刻出现那一行，再重取。 */
  const onCreated = (next: AssistantConfig): void => {
    setCreateOpen(false);
    writeList((current) => upsertAssistant(current, next));
    refresh();
  };
  const onChanged = (next: AssistantConfig): void => {
    writeList((current) => upsertAssistant(current, next));
    refresh();
  };
  const onDefault = (next: AssistantConfig): void => {
    // 服务器先清后立：清单里先只有它带默认，重取回来还是这样。
    writeList((current) => withDefault(upsertAssistant(current, next), next.id));
    refresh();
  };
  const onRemoved = (id: string): void => {
    writeList((current) => current.filter((item) => item.id !== id));
    refresh();
  };

  const failure: Explanation | null =
    list.data && !list.data.ok ? explainFailure(list.data.failure, list.data.details) : null;
  const assistants = list.data?.ok === true ? list.data.data.assistants : undefined;

  return (
    <Panel
      title="助手"
      aria-label="助手"
      actions={
        <Button onClick={() => setCreateOpen(true)}>
          <Plus />
          登记助手
        </Button>
      }
    >
      <div className="space-y-4">
        <p className="text-ink-2">{PANEL_DESCRIPTION}</p>
        {/* 取失败如实说，不冒充「还没有」：清单没取到就不下结论。 */}
        {failure !== null ? (
          <Notice tone="error" title="助手清单拉取失败" requestId={failure.requestId}>
            {failure.detail}
          </Notice>
        ) : null}
        {assistants !== undefined && assistants.length === 0 ? (
          <div className="py-8 text-center">
            <p className="text-ink-2">{EMPTY_TEXT}</p>
            <div className="mt-4">
              <Button onClick={() => setCreateOpen(true)}>
                <Plus />
                登记助手
              </Button>
            </div>
          </div>
        ) : null}
        {assistants !== undefined && assistants.length > 0 ? (
          <ItemList aria-label="助手清单">
            {assistants.map((assistant) => (
              <AssistantRow
                key={assistant.id}
                assistant={assistant}
                onChanged={onChanged}
                onDefault={onDefault}
                onRemoved={onRemoved}
              />
            ))}
          </ItemList>
        ) : null}
        {list.isPending ? <p className="text-ink-2">正在取助手……</p> : null}
      </div>
      {createOpen ? (
        <AssistantDialog
          mode="create"
          onClose={() => setCreateOpen(false)}
          onSaved={onCreated}
          onSessionExpired={() => {
            setCreateOpen(false);
            expire();
          }}
        />
      ) : null}
    </Panel>
  );
}
