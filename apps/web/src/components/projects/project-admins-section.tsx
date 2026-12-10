import {
  Button,
  ConfirmButton,
  ItemAvatar,
  ItemList,
  ItemMain,
  Notice,
  StatusBadge,
  TextInput,
} from "@nexus/ui-kit";
import { X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { formatSyncedSourceLabel, type BridgeSyncedUser } from "../../lib/face-bridge.ts";
import type { Explanation } from "../../lib/failure.ts";
import { accountTitle, findPerson, shortId, type Person } from "../../lib/people.ts";
import {
  canRemoveProjectAdmin,
  filterPeopleByQuery,
  hasRemovedProjectAdmins,
  sameIdSet,
} from "../../lib/project-acl.ts";
import { avatarLetter } from "../account-menu.tsx";
import { DisabledBadge } from "../groups/pick-row.tsx";

export interface ProjectAdminsSectionProps {
  people: readonly Person[] | undefined;
  syncedByUserId?: ReadonlyMap<string, BridgeSyncedUser> | undefined;
  serverAdminIds: readonly string[];
  draftAdminIds: readonly string[];
  isSystemAdmin: boolean;
  busy: boolean;
  savingAdmins: boolean;
  submitFailure: Explanation | null;
  savedNotice: boolean;
  onChangeDraft: (nextIds: string[]) => void;
  onSaveAdmins: () => Promise<void>;
}

/**
 * `ProjectTeamDrawer` 区块二：工程管理员查看与（系统管理员专属）增补/移交（2026-12-10 T-0116，设计 2A §8.1.2）。
 * 工程管理员只读查看名单；系统管理员可增补或经 8 秒两步确认 `ConfirmButton` 移交，且至少保留 1 名管理员。
 */
export function ProjectAdminsSection({
  people,
  syncedByUserId,
  serverAdminIds,
  draftAdminIds,
  isSystemAdmin,
  busy,
  savingAdmins,
  submitFailure,
  savedNotice,
  onChangeDraft,
  onSaveAdmins,
}: ProjectAdminsSectionProps) {
  const [query, setQuery] = useState("");
  const [armed, setArmed] = useState(false);

  useEffect(() => {
    setArmed(false);
  }, [draftAdminIds]);

  const draftSet = useMemo(() => new Set(draftAdminIds), [draftAdminIds]);
  const dirty = useMemo(
    () => !sameIdSet(serverAdminIds, draftAdminIds),
    [serverAdminIds, draftAdminIds],
  );
  const hasTransfer = useMemo(
    () => hasRemovedProjectAdmins(serverAdminIds, draftAdminIds),
    [serverAdminIds, draftAdminIds],
  );
  const candidates = useMemo(() => {
    if (!isSystemAdmin || people === undefined) return [];
    return filterPeopleByQuery(
      people.filter((person) => !draftSet.has(person.id)),
      query,
    );
  }, [isSystemAdmin, people, draftSet, query]);

  return (
    <section
      aria-label="工程管理员"
      className="space-y-3 rounded-card border border-border bg-card p-4"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-ui font-semibold text-foreground">工程管理员</h3>
        <span className="text-caption tabular-nums text-ink-3">
          共 {String(draftAdminIds.length)} 人
        </span>
      </div>

      <p className="text-ui text-ink-2">
        {isSystemAdmin
          ? "工程管理员拥有本工程元数据、研发协作者与生产应用访问名单的管理权，至少须保留 1 人。"
          : "工程管理员拥有本工程元数据、研发协作者与生产应用访问名单的管理权；增补与移交由系统管理员操作。"}
      </p>

      {submitFailure !== null ? (
        <Notice tone="error" title={submitFailure.title} requestId={submitFailure.requestId}>
          {submitFailure.detail}
        </Notice>
      ) : null}

      {savedNotice && !dirty ? (
        <Notice tone="success" title="工程管理员已更新">
          最新工程管理员名单已生效。
        </Notice>
      ) : null}

      <div className="rounded-control border border-border p-1.5">
        <ItemList aria-label="当前工程管理员清单">
          {draftAdminIds.map((id) => {
            const person = people === undefined ? undefined : findPerson(id, people);
            const synced = syncedByUserId?.get(id);
            const removable = canRemoveProjectAdmin(draftAdminIds, id);
            return (
              <li key={id} className="flex flex-wrap items-center gap-3 rounded-control px-3 py-2">
                <ItemAvatar
                  letter={person !== undefined ? avatarLetter(accountTitle(person)) : "?"}
                />
                <ItemMain
                  title={
                    <span className="inline-flex flex-wrap items-center gap-1.5">
                      <span>{person !== undefined ? accountTitle(person) : shortId(id)}</span>
                      <StatusBadge tone="ok">工程管理员</StatusBadge>
                      {synced !== undefined ? (
                        <StatusBadge tone="neutral">
                          {formatSyncedSourceLabel(synced.sourceNode)}
                        </StatusBadge>
                      ) : null}
                      {person === undefined && people !== undefined ? <DisabledBadge /> : null}
                    </span>
                  }
                  subtitle={
                    person !== undefined ? `@${person.username}` : `编号前八位 ${shortId(id)}`
                  }
                />
                {isSystemAdmin ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy || !removable}
                    title={removable ? undefined : "至少保留 1 名工程管理员"}
                    onClick={() => onChangeDraft(draftAdminIds.filter((item) => item !== id))}
                    className="shrink-0"
                  >
                    移除
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ItemList>
      </div>

      {isSystemAdmin && people !== undefined ? (
        <div className="space-y-2.5 pt-1">
          <TextInput
            label="搜索管理员候选人"
            placeholder="按显示名或用户名搜索"
            value={query}
            disabled={busy}
            autoCapitalize="none"
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setQuery(event.target.value)}
            trailing={
              query !== "" ? (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="清空管理员候选搜索"
                  disabled={busy}
                  onClick={() => setQuery("")}
                >
                  <X />
                </Button>
              ) : undefined
            }
          />

          {candidates.length === 0 ? (
            <p className="text-ui text-ink-2">
              {query.trim() !== "" ? "没有匹配的候选成员。" : "全部在册成员均已是工程管理员。"}
            </p>
          ) : (
            <div className="max-h-40 overflow-y-auto rounded-control border border-border p-1.5">
              <ItemList aria-label="工程管理员候选人清单">
                {candidates.map((person) => {
                  const synced = syncedByUserId?.get(person.id);
                  return (
                    <li
                      key={person.id}
                      className="flex flex-wrap items-center gap-3 rounded-control px-3 py-2"
                    >
                      <ItemAvatar letter={avatarLetter(accountTitle(person))} />
                      <ItemMain
                        title={
                          <span className="inline-flex flex-wrap items-center gap-1.5">
                            <span>{accountTitle(person)}</span>
                            {synced !== undefined ? (
                              <StatusBadge tone="neutral">
                                {formatSyncedSourceLabel(synced.sourceNode)}
                              </StatusBadge>
                            ) : null}
                          </span>
                        }
                        subtitle={`@${person.username}`}
                      />
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        onClick={() => onChangeDraft([...draftAdminIds, person.id])}
                        className="shrink-0"
                      >
                        设为管理员
                      </Button>
                    </li>
                  );
                })}
              </ItemList>
            </div>
          )}

          {armed ? (
            <p className="text-ui text-ink-2">
              {hasTransfer
                ? "确认后被移除的原管理员将立即失去本工程的管理权。"
                : "确认后所选成员将立即获得本工程管理员权限。"}
            </p>
          ) : null}

          <div className="flex flex-wrap items-center gap-2">
            <ConfirmButton
              variant="default"
              size="sm"
              disabled={busy || !dirty || draftAdminIds.length === 0}
              confirmLabel={hasTransfer ? "再点一次确认移交" : "再点一次确认保存"}
              confirmTitle="工程管理员变更将立即生效"
              onArm={() => setArmed(true)}
              onReset={() => setArmed(false)}
              onConfirm={() => {
                setArmed(false);
                void onSaveAdmins();
              }}
            >
              {savingAdmins ? "正在保存……" : "保存工程管理员"}
            </ConfirmButton>
            {dirty && !busy ? (
              <Button variant="ghost" size="sm" onClick={() => onChangeDraft([...serverAdminIds])}>
                还原
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}
