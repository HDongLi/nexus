import { Button, Notice, SelectInput, StatusBadge, TextInput } from "@nexus/ui-kit";
import { useEffect, useState } from "react";
import type { Explanation } from "../../lib/failure.ts";
import {
  BUSINESS_DOMAIN_MAX_CODEPOINTS,
  LITERATURE_BUSINESS_DOMAIN_PRESETS,
  LITERATURE_INTENT_GENRE_OPTIONS,
  formatBusinessDomainLabel,
  intentGenreBadgeOf,
  taxonomyOriginBadgeOf,
  validateBusinessDomainInput,
  type LiteratureCase,
  type LiteratureIntentGenre,
} from "../../lib/literature.ts";

export interface CaseTaxonomyCalibratorProps {
  caseItem: LiteratureCase;
  calibrating: boolean;
  calibrateFailure: Explanation | null;
  calibrateSaved: boolean;
  onCalibrate: (input: {
    businessDomain: string;
    intentGenre: LiteratureIntentGenre;
  }) => Promise<boolean>;
}

/**
 * 两级管理员（系统管理员或本工程管理员）原位「案卷分类校准」交互面板（2026-12-12 T-0126，设计 §5.1）。
 * 校准后置 `taxonomyOverridden = true` 锁死防自动覆盖，并发射 L3_decision 审计事件。
 */
export function CaseTaxonomyCalibrator({
  caseItem,
  calibrating,
  calibrateFailure,
  calibrateSaved,
  onCalibrate,
}: CaseTaxonomyCalibratorProps) {
  const [expanded, setExpanded] = useState(false);
  const [domainInput, setDomainInput] = useState(caseItem.businessDomain);
  const [genreInput, setGenreInput] = useState<LiteratureIntentGenre>(caseItem.intentGenre);

  useEffect(() => {
    setExpanded(false);
  }, [caseItem.id]);

  useEffect(() => {
    setDomainInput(caseItem.businessDomain);
    setGenreInput(caseItem.intentGenre);
  }, [caseItem.id, caseItem.businessDomain, caseItem.intentGenre]);

  const check = validateBusinessDomainInput(domainInput);
  const originBadge = taxonomyOriginBadgeOf(caseItem.taxonomyOverridden);
  const currentGenre = intentGenreBadgeOf(caseItem.intentGenre);
  const codepointLen = [...domainInput.trim()].length;

  const handleSave = async (): Promise<void> => {
    if (!check.ok || calibrating) return;
    await onCalibrate({ businessDomain: check.value, intentGenre: genreInput });
  };

  return (
    <div
      role="region"
      aria-label="案卷分类校准"
      className="space-y-3 rounded-control border border-border bg-fill p-3.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="font-medium text-foreground">分类校准</span>
          <StatusBadge tone={originBadge.tone}>{originBadge.label}</StatusBadge>
          <span className="break-all text-caption text-ink-2">
            {formatBusinessDomainLabel(caseItem.businessDomain)} · {currentGenre.label}
          </span>
        </div>
        <Button
          variant="secondary"
          size="sm"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? "收起校准" : "校准分类"}
        </Button>
      </div>

      {expanded ? (
        <div className="space-y-3 border-t border-border pt-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {LITERATURE_BUSINESS_DOMAIN_PRESETS.map((preset) => {
              const selected = domainInput.trim() === preset;
              return (
                <button
                  key={preset}
                  type="button"
                  aria-pressed={selected}
                  disabled={calibrating}
                  onClick={() => setDomainInput(preset)}
                  className={
                    selected
                      ? "rounded-control border border-primary bg-brand-soft px-2.5 py-1 text-caption font-medium text-primary outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                      : "rounded-control border border-border bg-card px-2.5 py-1 text-caption text-foreground transition-colors hover:bg-fill outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                  }
                >
                  {preset}
                </button>
              );
            })}
            <button
              type="button"
              disabled={calibrating}
              onClick={() => setDomainInput("")}
              className="rounded-control border border-border bg-card px-2.5 py-1 text-caption text-ink-2 transition-colors hover:bg-fill hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              清空归域
            </button>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <TextInput
              label="业务职能域"
              placeholder="选择预设或输入最多 32 个码点自定义业务域…"
              autoComplete="off"
              disabled={calibrating}
              value={domainInput}
              onChange={(e) => setDomainInput(e.target.value)}
              error={check.ok ? undefined : check.error}
            />

            <SelectInput
              label="变更意图题材"
              disabled={calibrating}
              value={genreInput}
              onChange={(e) => setGenreInput(e.target.value as LiteratureIntentGenre)}
            >
              {LITERATURE_INTENT_GENRE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </SelectInput>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-mono text-caption text-ink-3">
              {String(codepointLen)} / {String(BUSINESS_DOMAIN_MAX_CODEPOINTS)} 码点
            </span>
            <Button
              size="sm"
              disabled={calibrating || !check.ok}
              aria-busy={calibrating}
              onClick={() => void handleSave()}
            >
              {calibrating ? "正在保存…" : "保存分类校准"}
            </Button>
          </div>
        </div>
      ) : null}

      {calibrateSaved ? (
        <Notice tone="success" title="案卷分类已人工校准并锁定">
          当前案卷已锁定为「{formatBusinessDomainLabel(caseItem.businessDomain)} ·{" "}
          {currentGenre.label}」，后续自动信号不会覆盖该结论，审计留痕已归入 L3 决策层。
        </Notice>
      ) : null}

      {calibrateFailure !== null ? (
        <Notice tone="error" title={calibrateFailure.title} requestId={calibrateFailure.requestId}>
          {calibrateFailure.detail}
        </Notice>
      ) : null}
    </div>
  );
}
