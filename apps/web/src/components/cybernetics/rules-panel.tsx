import {
  Button,
  InlineCode,
  Notice,
  Panel,
  SelectInput,
  StatusBadge,
  Switch,
  TextInput,
} from "@nexus/ui-kit";
import { History, SlidersHorizontal } from "lucide-react";
import { useEffect, useState } from "react";
import {
  buildGuardrailRuleModePatch,
  extractGuardrailRuleMode,
  guardrailModeLabelOf,
  type GuardrailRuleMode,
  type PatchCyberneticsRuleBody,
} from "../../lib/cybernetics-guardrail.ts";
import {
  cyberneticsActionLabel,
  parseCooldownSecondsInput,
  type CyberneticsRule,
  type CyberneticsRuleVersion,
} from "../../lib/cybernetics.ts";
import type { Explanation } from "../../lib/failure.ts";
import { formatLocalTime } from "../../lib/time.ts";
import { RuleVersionsDialog } from "./rule-versions-dialog.tsx";

export interface RulesPanelProps {
  rules: readonly CyberneticsRule[] | undefined;
  activeCooldownCount: number;
  pending: boolean;
  failure: Explanation | null;
  onPatchRule: (
    ruleId: string,
    body: PatchCyberneticsRuleBody,
  ) => Promise<{ ok: true; rule: CyberneticsRule } | { ok: false; failure: Explanation }>;
  versionRuleId: string | null;
  onOpenVersions: (ruleId: string) => void;
  onCloseVersions: () => void;
  ruleVersions: readonly CyberneticsRuleVersion[];
  versionsPending: boolean;
  versionsFailure: Explanation | null;
}

function RuleRow({
  rule,
  onPatchRule,
  onOpenVersions,
}: {
  rule: CyberneticsRule;
  onPatchRule: RulesPanelProps["onPatchRule"];
  onOpenVersions: (ruleId: string) => void;
}) {
  const [cooldownDraft, setCooldownDraft] = useState(() => String(rule.cooldownSeconds));
  const [fieldError, setFieldError] = useState<string | undefined>(undefined);
  const [rowFailure, setRowFailure] = useState<Explanation | null>(null);
  const [saving, setSaving] = useState(false);

  const isMcpGuardrail = rule.actionKind === "allow_critical_mcp_tool";
  const guardrailMode = isMcpGuardrail ? extractGuardrailRuleMode(rule) : null;

  useEffect(() => {
    setCooldownDraft(String(rule.cooldownSeconds));
  }, [rule.cooldownSeconds, rule.version]);

  const handleToggle = async (nextEnabled: boolean): Promise<void> => {
    if (saving) return;
    setSaving(true);
    setRowFailure(null);
    const res = await onPatchRule(rule.id, { enabled: nextEnabled });
    setSaving(false);
    if (!res.ok) setRowFailure(res.failure);
  };

  const handleModeChange = async (nextMode: GuardrailRuleMode): Promise<void> => {
    if (saving || guardrailMode === nextMode) return;
    setSaving(true);
    setRowFailure(null);
    const res = await onPatchRule(rule.id, buildGuardrailRuleModePatch(rule, nextMode));
    setSaving(false);
    if (!res.ok) setRowFailure(res.failure);
  };

  const handleSaveCooldown = async (): Promise<void> => {
    if (saving) return;
    const parsed = parseCooldownSecondsInput(cooldownDraft);
    if (parsed.value === undefined) {
      setFieldError(parsed.error);
      return;
    }
    if (parsed.value === rule.cooldownSeconds) return;
    setSaving(true);
    setFieldError(undefined);
    setRowFailure(null);
    const res = await onPatchRule(rule.id, { cooldownSeconds: parsed.value });
    setSaving(false);
    if (!res.ok) setRowFailure(res.failure);
  };

  const cooldownDirty = cooldownDraft.trim() !== String(rule.cooldownSeconds);

  return (
    <li
      aria-label={`控制规则 ${rule.name}`}
      className="space-y-3 rounded-card border border-border bg-card p-4"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="break-words font-medium text-foreground">{rule.name}</span>
            <InlineCode className="text-caption">{rule.id}</InlineCode>
            <StatusBadge tone={rule.enabled ? "ok" : "neutral"}>
              v{String(rule.version)} · {rule.enabled ? "已启用" : "已停用"}
            </StatusBadge>
            {rule.approvalLocked ? (
              <StatusBadge tone="warn">强制人工两步确认</StatusBadge>
            ) : guardrailMode !== null ? (
              <StatusBadge tone={guardrailMode === "deny" ? "fail" : "warn"}>
                护栏模式：{guardrailModeLabelOf(guardrailMode)}
              </StatusBadge>
            ) : (
              <StatusBadge tone="neutral">
                {rule.requireApproval ? "需人工确认" : "免审批自动响应"}
              </StatusBadge>
            )}
          </div>
          <p className="break-words text-ink-2">{rule.description}</p>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-ink-3">
            <span>
              触发信号 {rule.triggerKind} → {cyberneticsActionLabel(rule.actionKind)}
            </span>
            <span className="font-mono">跳数上限 &lt;= {String(rule.maxHops)}</span>
            <span>更新于 {formatLocalTime(rule.updatedAt)}</span>
          </div>
        </div>

        <Button
          variant="secondary"
          size="sm"
          disabled={saving}
          onClick={() => onOpenVersions(rule.id)}
        >
          <History />
          版本历史
        </Button>
      </div>

      <div className="flex flex-col gap-3 rounded-control border border-border bg-fill p-3 sm:flex-row sm:items-end sm:justify-between">
        <Switch
          label={`启用 ${rule.name}`}
          checked={rule.enabled}
          disabled={saving}
          onCheckedChange={(checked) => void handleToggle(checked)}
        />

        <div className="flex flex-wrap items-end gap-3">
          {guardrailMode !== null ? (
            <div className="w-52">
              <SelectInput
                label="护栏处置模式"
                value={guardrailMode}
                disabled={saving}
                onChange={(e) => void handleModeChange(e.target.value as GuardrailRuleMode)}
              >
                <option value="require_approval">需人工确认（待确认单）</option>
                <option value="deny">代码硬阻断（直接拦截）</option>
              </SelectInput>
            </div>
          ) : null}

          <div className="flex flex-wrap items-end gap-2">
            <div className="w-40">
              <TextInput
                label="冷却秒数"
                inputMode="numeric"
                autoComplete="off"
                disabled={saving}
                value={cooldownDraft}
                onChange={(e) => {
                  setCooldownDraft(e.target.value);
                  setFieldError(undefined);
                }}
                error={fieldError}
              />
            </div>
            <Button
              variant="secondary"
              size="sm"
              disabled={saving || !cooldownDirty}
              aria-busy={saving}
              onClick={() => void handleSaveCooldown()}
            >
              {saving ? "保存中…" : "保存冷却"}
            </Button>
          </div>
        </div>
      </div>

      {rowFailure !== null ? (
        <Notice tone="error" title={rowFailure.title} requestId={rowFailure.requestId}>
          {rowFailure.detail}
        </Notice>
      ) : null}
    </li>
  );
}

/**
 * 控制芯核第二区：版本化规则清单与不可变版本历史抽屉（2026-12-11 T-0122，2026-12-12 T-0138 增补护栏模式切换）。
 */
export function RulesPanel({
  rules,
  activeCooldownCount,
  pending,
  failure,
  onPatchRule,
  versionRuleId,
  onOpenVersions,
  onCloseVersions,
  ruleVersions,
  versionsPending,
  versionsFailure,
}: RulesPanelProps) {
  return (
    <>
      <Panel
        title="版本化规则清单"
        icon={<SlidersHorizontal />}
        aria-label="版本化规则清单"
        actions={
          <StatusBadge tone="neutral">活跃冷却指纹 {String(activeCooldownCount)}</StatusBadge>
        }
      >
        <div className="space-y-3">
          {failure !== null ? (
            <Notice
              tone="error"
              title={`规则清单拉取失败：${failure.title}`}
              requestId={failure.requestId}
            >
              {failure.detail}
            </Notice>
          ) : null}

          {pending && rules === undefined ? (
            <p className="text-ink-2">正在加载控制芯核版本化规则……</p>
          ) : null}

          {rules !== undefined && rules.length > 0 ? (
            <ul aria-label="控制芯核规则列表" className="space-y-3">
              {rules.map((rule) => (
                <RuleRow
                  key={rule.id}
                  rule={rule}
                  onPatchRule={onPatchRule}
                  onOpenVersions={onOpenVersions}
                />
              ))}
            </ul>
          ) : null}
        </div>
      </Panel>

      {versionRuleId !== null ? (
        <RuleVersionsDialog
          ruleId={versionRuleId}
          versions={ruleVersions}
          pending={versionsPending}
          failure={versionsFailure}
          onClose={onCloseVersions}
        />
      ) : null}
    </>
  );
}
