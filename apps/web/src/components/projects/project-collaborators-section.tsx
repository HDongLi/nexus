import {
  Button,
  ItemAvatar,
  ItemList,
  ItemMain,
  Notice,
  StatusBadge,
  TextInput,
  cn,
} from "@nexus/ui-kit";
import { X } from "lucide-react";
import { useMemo, useState } from "react";
import { formatSyncedSourceLabel, type BridgeSyncedUser } from "../../lib/face-bridge.ts";
import type { Explanation } from "../../lib/failure.ts";
import { accountTitle, findPerson, shortId, type Person } from "../../lib/people.ts";
import { filterPeopleByQuery, sameIdSet, toggleIdSelection } from "../../lib/project-acl.ts";
import { avatarLetter } from "../account-menu.tsx";
import { DisabledBadge } from "../groups/pick-row.tsx";

export interface ProjectCollaboratorsSectionProps {
  people: readonly Person[] | undefined;
  syncedByUserId?: ReadonlyMap<string, BridgeSyncedUser> | undefined;
  serverAdminIds: readonly string[];
  serverEditorIds: readonly string[];
  draftEditorIds: readonly string[];
  busy: boolean;
  savingCollab: boolean;
  submitFailure: Explanation | null;
  savedNotice: boolean;
  onChangeDraft: (nextIds: string[]) => void;
  onSaveCollaborators: () => Promise<void>;
}

/**
 * `ProjectTeamDrawer` 区块一：研发协作者（`Dev` 编辑权 `role = 'editor'`）搜索与增删（2026-12-10 T-0116，设计 2A §8.1.2）。
 * 自动排除当前工程管理员，提交整体替换至 `PUT /api/v1/projects/{projectId}/collaborators`。
 */
export function ProjectCollaboratorsSection({
  people,
  syncedByUserId,
  serverAdminIds,
  serverEditorIds,
  draftEditorIds,
  busy,
  savingCollab,
  submitFailure,
  savedNotice,
  onChangeDraft,
  onSaveCollaborators,
}: ProjectCollaboratorsSectionProps) {
  const [searchQuery, setSearchQuery] = useState("");

  const serverAdminSet = useMemo(() => new Set(serverAdminIds), [serverAdminIds]);
  const draftEditorSet = useMemo(() => new Set(draftEditorIds), [draftEditorIds]);
  const dirty = useMemo(
    () => !sameIdSet(serverEditorIds, draftEditorIds),
    [serverEditorIds, draftEditorIds],
  );

  const candidatePeople = useMemo(() => {
    if (people === undefined) return [];
    const eligible = people.filter((person) => !serverAdminSet.has(person.id));
    return filterPeopleByQuery(eligible, searchQuery);
  }, [people, serverAdminSet, searchQuery]);

  const disabledEditors = useMemo(() => {
    if (people === undefined) return [];
    return draftEditorIds.filter(
      (id) => !serverAdminSet.has(id) && findPerson(id, people) === undefined,
    );
  }, [people, draftEditorIds, serverAdminSet]);

  return (
    <section
      aria-label="研发协作者"
      className="space-y-3 rounded-card border border-border bg-card p-4"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-ui font-semibold text-foreground">研发协作者</h3>
        <span className="text-caption tabular-nums text-ink-3">
          已选 {String(draftEditorIds.length)} 人
        </span>
      </div>

      <p className="text-ui text-ink-2">
        获授权成员可在研发工作台参与问答、创建沙盒、实时预览与推送代码。
      </p>

      {submitFailure !== null ? (
        <Notice tone="error" title={submitFailure.title} requestId={submitFailure.requestId}>
          {submitFailure.detail}
        </Notice>
      ) : null}

      {savedNotice && !dirty ? (
        <Notice tone="success" title="研发协作者已保存">
          协作者名单变更已立即生效。
        </Notice>
      ) : null}

      <TextInput
        data-autofocus
        label="搜索研发协作者"
        placeholder="按显示名或用户名搜索"
        value={searchQuery}
        disabled={busy}
        autoCapitalize="none"
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => setSearchQuery(event.target.value)}
        trailing={
          searchQuery !== "" ? (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="清空协作者搜索"
              disabled={busy}
              onClick={() => setSearchQuery("")}
            >
              <X />
            </Button>
          ) : undefined
        }
      />

      {candidatePeople.length === 0 && disabledEditors.length === 0 ? (
        <p className="text-ui text-ink-2">
          {searchQuery.trim() !== "" ? "没有匹配的在册人员。" : "暂无可添加的其他在册人员。"}
        </p>
      ) : (
        <div className="max-h-52 overflow-y-auto rounded-control border border-border p-1.5">
          <ItemList aria-label="研发协作者选人清单">
            {disabledEditors.map((id) => (
              <li
                key={id}
                className="flex flex-wrap items-center gap-3 rounded-control bg-fill px-3 py-2"
              >
                <ItemAvatar letter="?" />
                <ItemMain
                  title={
                    <span className="inline-flex flex-wrap items-center gap-1.5">
                      <span className="font-mono">{shortId(id)}</span>
                      <DisabledBadge />
                    </span>
                  }
                  subtitle={`编号前八位 ${shortId(id)}`}
                />
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={busy}
                  onClick={() => onChangeDraft(toggleIdSelection(draftEditorIds, id))}
                >
                  移除
                </Button>
              </li>
            ))}
            {candidatePeople.map((person) => {
              const selected = draftEditorSet.has(person.id);
              const synced = syncedByUserId?.get(person.id);
              return (
                <li
                  key={person.id}
                  className={cn(
                    "flex flex-wrap items-center gap-3 rounded-control px-3 py-2 transition-colors",
                    selected ? "bg-fill" : undefined,
                  )}
                >
                  <ItemAvatar letter={avatarLetter(accountTitle(person))} />
                  <ItemMain
                    title={
                      <span className="inline-flex flex-wrap items-center gap-1.5">
                        <span>{accountTitle(person)}</span>
                        {selected ? <StatusBadge tone="ok">协作者</StatusBadge> : null}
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
                    variant={selected ? "secondary" : "ghost"}
                    size="sm"
                    aria-pressed={selected}
                    disabled={busy}
                    onClick={() => onChangeDraft(toggleIdSelection(draftEditorIds, person.id))}
                    className="shrink-0"
                  >
                    {selected ? "移除" : "添加"}
                  </Button>
                </li>
              );
            })}
          </ItemList>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          disabled={busy || !dirty}
          aria-busy={savingCollab}
          onClick={() => void onSaveCollaborators()}
        >
          {savingCollab ? "正在保存……" : "保存协作者"}
        </Button>
        {dirty && !busy ? (
          <Button variant="ghost" size="sm" onClick={() => onChangeDraft([...serverEditorIds])}>
            还原
          </Button>
        ) : null}
      </div>
    </section>
  );
}
