import { Button, Dialog, Notice, Panel, SelectInput, Switch, TextInput } from "@nexus/ui-kit";
import { Plus, Route } from "lucide-react";
import { useState, type FormEvent } from "react";
import { CAPABILITY_SLUG_RE, mergeRouteSlots } from "../../lib/ai-gateway.ts";
import { explainFailure, type Explanation } from "../../lib/failure.ts";
import type { AiGatewayPageModel } from "../../lib/use-ai-gateway.ts";
import { RouteRow } from "./route-row.tsx";

export interface RoutesTabProps {
  model: AiGatewayPageModel;
}

/**
 * 「模型路由」页签（规格 GW-18..GW-24、GW-53，2026-12-07 W2-P5-FE）。
 * 上方为默认能力与严格模式策略条，下方展示 4 个建议槽位加自定义能力路由列表。
 */
export function RoutesTab({ model }: RoutesTabProps) {
  const [customCaps, setCustomCaps] = useState<string[]>([]);
  const [addOpen, setAddOpen] = useState(false);
  const [newCap, setNewCap] = useState("");
  const [newCapError, setNewCapError] = useState<string | undefined>(undefined);
  const [policyBusy, setPolicyBusy] = useState(false);
  const [policyFailure, setPolicyFailure] = useState<Explanation | null>(null);

  const routes = model.routesData?.routes ?? [];
  const providers = model.providers ?? [];
  const defaultCapability =
    model.config?.defaultCapability ?? model.routesData?.defaultCapability ?? "text";
  const strictModels = model.config?.strictModels ?? model.routesData?.strictModels ?? false;
  const defaultProviderId = model.config?.defaultProviderId ?? null;

  const slots = mergeRouteSlots(routes, customCaps);
  const routeByCap = new Map(routes.map((item) => [item.capability, item]));

  const updateDefaultCapability = async (next: string): Promise<void> => {
    if (policyBusy || next === defaultCapability) return;
    setPolicyBusy(true);
    setPolicyFailure(null);
    const res = await model.patchConfig({ defaultCapability: next });
    setPolicyBusy(false);
    if (res !== null && !res.ok) setPolicyFailure(explainFailure(res.failure, res.details));
  };

  const toggleStrictModels = async (checked: boolean): Promise<void> => {
    if (policyBusy) return;
    setPolicyBusy(true);
    setPolicyFailure(null);
    const res = await model.patchConfig({ strictModels: checked });
    setPolicyBusy(false);
    if (res !== null && !res.ok) setPolicyFailure(explainFailure(res.failure, res.details));
  };

  const submitCustomCap = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const normalized = newCap.trim().toLowerCase();
    if (!CAPABILITY_SLUG_RE.test(normalized)) {
      setNewCapError("能力名须以小写字母或数字开头，可含短横线或下划线，长度 1–40");
      return;
    }
    if (slots.includes(normalized)) {
      setNewCapError("该能力名已在列表中");
      return;
    }
    setCustomCaps((prev) => [...prev, normalized]);
    setNewCap("");
    setNewCapError(undefined);
    setAddOpen(false);
  };

  return (
    <div className="space-y-4">
      <Panel title="路由策略" icon={<Route />}>
        <div className="space-y-4">
          {model.routesFailure !== null ? (
            <Notice
              tone="error"
              title={`路由表拉取失败：${model.routesFailure.explanation.title}`}
              requestId={model.routesFailure.requestId}
            >
              {model.routesFailure.explanation.detail}
            </Notice>
          ) : null}

          {policyFailure !== null ? (
            <Notice tone="error" title={policyFailure.title} requestId={policyFailure.requestId}>
              {policyFailure.detail}
            </Notice>
          ) : null}

          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 md:items-start">
            <SelectInput
              label="默认能力"
              hint={
                routes.length === 0
                  ? "路由表为空时首次保存路由会自动对准该能力。"
                  : "非严格模式下未登记的能力名将自动回落到此处。"
              }
              value={defaultCapability}
              disabled={policyBusy || routes.length === 0}
              onChange={(e) => void updateDefaultCapability(e.target.value)}
            >
              {routes.length === 0 ? (
                <option value={defaultCapability}>{defaultCapability}</option>
              ) : (
                routes.map((item) => (
                  <option key={item.capability} value={item.capability}>
                    {item.capability}（{item.model}）
                  </option>
                ))
              )}
            </SelectInput>

            <div className="md:pt-7">
              <Switch
                label="严格模式"
                hint="开启后未登记的能力名直接回 400，不自动回落默认能力。"
                checked={strictModels}
                disabled={policyBusy || model.config === undefined}
                onCheckedChange={(checked) => void toggleStrictModels(checked)}
              />
            </div>
          </div>
        </div>
      </Panel>

      <Panel
        title="能力路由表"
        actions={
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              setNewCap("");
              setNewCapError(undefined);
              setAddOpen(true);
            }}
          >
            <Plus />
            新增能力
          </Button>
        }
      >
        <div className="space-y-4">
          <p className="text-ui text-ink-2">
            应用请求只需填写能力名（如 text、vision、ocr、embedding）。每条路由支持按表单现值发起
            1-token 连通探针，先测通再保存。
          </p>

          {model.routesData === undefined && model.routesPending ? (
            <p className="text-ui text-ink-2">正在加载能力路由表……</p>
          ) : (
            <ul className="space-y-3" aria-label="能力路由列表">
              {slots.map((capability) => (
                <RouteRow
                  key={capability}
                  capability={capability}
                  route={routeByCap.get(capability)}
                  isDefaultCapability={capability === defaultCapability}
                  savedRoutesCount={routes.length}
                  providers={providers}
                  defaultProviderId={defaultProviderId}
                  onSave={model.upsertRoute}
                  onDelete={model.deleteRoute}
                  onProbe={model.probeRoute}
                />
              ))}
            </ul>
          )}
        </div>
      </Panel>

      {addOpen ? (
        <Dialog
          title="新增自定义能力"
          description="新增后将在下方路由表中出现对应配置行，保存路由后即对应用生效。"
          onClose={() => setAddOpen(false)}
          footer={
            <>
              <Button variant="secondary" onClick={() => setAddOpen(false)}>
                取消
              </Button>
              <Button type="submit" form="ai-gateway-add-cap-form">
                加入列表
              </Button>
            </>
          }
        >
          <form id="ai-gateway-add-cap-form" noValidate onSubmit={submitCustomCap}>
            <TextInput
              label="能力名"
              placeholder="例如 audio、rerank"
              hint="小写字母、数字、短横线或下划线，1–40 字符。"
              autoComplete="off"
              spellCheck={false}
              data-autofocus
              value={newCap}
              onChange={(e) => {
                setNewCap(e.target.value);
                setNewCapError(undefined);
              }}
              error={newCapError}
            />
          </form>
        </Dialog>
      ) : null}
    </div>
  );
}
