import { Button, Notice, Panel } from "@nexus/ui-kit";
import { Plus, Server } from "lucide-react";
import { useState } from "react";
import type { AiGatewayPageModel } from "../../lib/use-ai-gateway.ts";
import { ProviderCard } from "./provider-card.tsx";
import { ProviderDialog } from "./provider-dialog.tsx";

export interface ProvidersTabProps {
  model: AiGatewayPageModel;
}

/**
 * 「供应商」页签（规格 GW-09..GW-16、GW-53、GW-54，2026-12-07 W2-P5-FE）。
 * 统一展示全部 OpenAI 兼容上游供应商，支持新增、按表单现值拉模型、设为默认、保存与禁删护栏。
 */
export function ProvidersTab({ model }: ProvidersTabProps) {
  const [createOpen, setCreateOpen] = useState(false);

  return (
    <div className="space-y-4">
      <Panel
        title="上游供应商"
        icon={<Server />}
        actions={
          <Button size="sm" onClick={() => setCreateOpen(true)}>
            <Plus />
            新增供应商
          </Button>
        }
      >
        <p className="text-ui text-ink-2">
          统一登记所有 OpenAI 兼容上游（含默认兜底供应商）。密钥仅保存在运行平台的环境变量中，
          页面不接收也不展示明文密钥。
        </p>
        {model.providersFailure !== null ? (
          <Notice
            tone="error"
            title={`供应商清单拉取失败：${model.providersFailure.explanation.title}`}
            requestId={model.providersFailure.requestId}
            className="mt-4"
          >
            {model.providersFailure.explanation.detail}
          </Notice>
        ) : null}
      </Panel>

      {model.providers === undefined ? (
        model.providersPending ? (
          <Panel>
            <p className="text-ui text-ink-2">正在加载供应商清单……</p>
          </Panel>
        ) : null
      ) : model.providers.length === 0 ? (
        <Panel>
          <p className="text-ui text-ink-2">
            尚未登记任何上游供应商。点击上方「新增供应商」添加第一家上游服务。
          </p>
        </Panel>
      ) : (
        <div className="space-y-4" role="list" aria-label="上游供应商列表">
          {model.providers.map((provider) => (
            <div key={provider.id} role="listitem">
              <ProviderCard
                provider={provider}
                onSave={model.updateProvider}
                onSetDefault={(providerId) => model.patchConfig({ defaultProviderId: providerId })}
                onDelete={model.deleteProvider}
                onDiscover={model.discoverModels}
              />
            </div>
          ))}
        </div>
      )}

      {createOpen ? (
        <ProviderDialog
          onClose={() => setCreateOpen(false)}
          onCreate={model.createProvider}
          onDiscover={model.discoverModels}
        />
      ) : null}
    </div>
  );
}
