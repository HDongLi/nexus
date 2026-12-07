import { ItemList, StatusBadge } from "@nexus/ui-kit";
import { ShieldCheck } from "lucide-react";
import {
  bindingFreshnessInfo,
  formatBindingSnapshotMeta,
  formatFailedLine,
  formatRegistrySnapshotMeta,
  registryFreshnessInfo,
  resolveTargetNames,
  type BackupBindingStatus,
  type BackupNameIndex,
  type BackupStatus,
  type RegistryBackupStatus,
} from "../../lib/backup.ts";

function BindingStatusRow({
  binding,
  nameIndex,
}: {
  binding: BackupBindingStatus;
  nameIndex: BackupNameIndex;
}) {
  const names = resolveTargetNames(binding, nameIndex);
  const freshness = bindingFreshnessInfo(binding);
  const snapshotMeta = formatBindingSnapshotMeta(binding);
  const failedLine = formatFailedLine(binding.lastFailedAt);

  return (
    <li className="rounded-card border border-border bg-card px-4 py-3">
      <div className="flex flex-col gap-2 md:flex-row md:items-center md:justify-between md:gap-4">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="break-words text-ui font-medium text-foreground">
              {names.projectName}
            </span>
            <span aria-hidden="true" className="text-caption text-ink-3">
              ·
            </span>
            <span className="break-words text-caption text-ink-2">{names.serverName}</span>
            <StatusBadge tone={freshness.tone}>{freshness.label}</StatusBadge>
          </div>
          {failedLine !== null ? (
            <p className="font-mono text-caption tabular-nums text-destructive">{failedLine}</p>
          ) : null}
        </div>

        <div className="shrink-0 font-mono text-caption tabular-nums text-ink-2 md:text-right">
          {snapshotMeta}
        </div>
      </div>
    </li>
  );
}

function RegistryStatusRow({ registry }: { registry: RegistryBackupStatus }) {
  const freshness = registryFreshnessInfo(registry);
  const snapshotMeta = formatRegistrySnapshotMeta(registry);
  const failedLine = formatFailedLine(registry.lastFailedAt);

  return (
    <li className="rounded-card border border-border bg-fill px-4 py-3">
      <div className="flex flex-col gap-2 md:flex-row md:items-center md:justify-between md:gap-4">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 text-ui font-medium text-foreground">
              <ShieldCheck aria-hidden="true" className="size-4 shrink-0 text-ink-3" />
              <span>平台本机快照（本机隔离）</span>
            </span>
            <StatusBadge tone={freshness.tone}>{freshness.label}</StatusBadge>
          </div>
          <p className="text-caption text-ink-2">
            本机 0600 隔离 · 独立轮换保留 {String(registry.keepCount)} 代，不经网络下载
          </p>
          {failedLine !== null ? (
            <p className="font-mono text-caption tabular-nums text-destructive">{failedLine}</p>
          ) : null}
        </div>

        <div className="shrink-0 font-mono text-caption tabular-nums text-ink-2 md:text-right">
          {snapshotMeta}
        </div>
      </div>
    </li>
  );
}

/**
 * 落点与本机注册表状态列表（规格 BK-18；设计 P3「界面设计」，2026-12-07 W2-P3-FE）。
 * 每条已部署且启用的工程绑定单列一行，另单列「平台本机快照（本机隔离）」行；
 * 窄屏（<768px）每行自动折为纵向卡片，保证 430px 下零横向溢出。
 */
export function BackupTargetsList({
  status,
  nameIndex,
}: {
  status: BackupStatus;
  nameIndex: BackupNameIndex;
}) {
  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-ui font-medium text-foreground">落点与本机快照状态</h3>
        <span className="text-caption tabular-nums text-ink-3">
          {status.bindings.length > 0
            ? `已纳入 ${String(status.bindings.length)} 个已部署落点`
            : "暂无已部署落点"}
        </span>
      </div>

      {status.bindings.length === 0 ? (
        <p className="text-ui text-ink-2">
          当前没有已部署且启用的工程绑定；工程完成首次发布后会自动纳入备份清单。
        </p>
      ) : null}

      <ItemList aria-label="备份落点状态" className="space-y-2.5">
        {status.bindings.map((binding) => (
          <BindingStatusRow key={binding.bindingId} binding={binding} nameIndex={nameIndex} />
        ))}
        <RegistryStatusRow registry={status.registry} />
      </ItemList>
    </div>
  );
}
