import { Button, ItemAvatar, ItemList, ItemMain, StatusBadge, TextInput, cn } from "@nexus/ui-kit";
import { X } from "lucide-react";
import { useMemo, useState } from "react";
import { accountTitle, findPerson, shortId, type Person } from "../../lib/people.ts";
import { filterPeopleByQuery, toggleIdSelection } from "../../lib/project-acl.ts";
import { avatarLetter } from "../account-menu.tsx";
import { DisabledBadge } from "../groups/pick-row.tsx";

export interface ProdDirectUsersSectionProps {
  people: readonly Person[] | undefined;
  draftUserIds: readonly string[];
  saving: boolean;
  onChangeDraft: (nextIds: string[]) => void;
}

/**
 * `ProdProjectAccessSheet` 直接访问用户（`role = 'viewer'`）搜索多选区块（2026-12-10 T-0116）。
 */
export function ProdDirectUsersSection({
  people,
  draftUserIds,
  saving,
  onChangeDraft,
}: ProdDirectUsersSectionProps) {
  const [userSearch, setUserSearch] = useState("");
  const draftUserSet = useMemo(() => new Set(draftUserIds), [draftUserIds]);

  const filteredPeople = useMemo(
    () => (people === undefined ? [] : filterPeopleByQuery(people, userSearch)),
    [people, userSearch],
  );
  const disabledUsers = useMemo(
    () =>
      people === undefined ? [] : draftUserIds.filter((id) => findPerson(id, people) === undefined),
    [people, draftUserIds],
  );

  return (
    <section
      aria-label="直接访问用户"
      className="space-y-2.5 rounded-card border border-border bg-card p-4"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-ui font-semibold text-foreground">直接访问用户</h3>
        <span className="text-caption tabular-nums text-ink-3">
          已选 {String(draftUserIds.length)} 人
        </span>
      </div>

      <TextInput
        data-autofocus
        label="搜索直接访问用户"
        placeholder="按显示名或用户名搜索"
        value={userSearch}
        disabled={saving}
        autoCapitalize="none"
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => setUserSearch(event.target.value)}
        trailing={
          userSearch !== "" ? (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="清空访问用户搜索"
              disabled={saving}
              onClick={() => setUserSearch("")}
            >
              <X />
            </Button>
          ) : undefined
        }
      />

      {filteredPeople.length === 0 && disabledUsers.length === 0 ? (
        <p className="text-ui text-ink-2">
          {userSearch.trim() !== "" ? "没有匹配的在册人员。" : "暂无在册人员。"}
        </p>
      ) : (
        <div className="max-h-48 overflow-y-auto rounded-control border border-border p-1.5">
          <ItemList aria-label="直接访问用户清单">
            {disabledUsers.map((id) => (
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
                  disabled={saving}
                  onClick={() => onChangeDraft(toggleIdSelection(draftUserIds, id))}
                >
                  移除
                </Button>
              </li>
            ))}
            {filteredPeople.map((person) => {
              const selected = draftUserSet.has(person.id);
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
                        {selected ? <StatusBadge tone="ok">直接访问</StatusBadge> : null}
                      </span>
                    }
                    subtitle={`@${person.username}`}
                  />
                  <Button
                    variant={selected ? "secondary" : "ghost"}
                    size="sm"
                    aria-pressed={selected}
                    disabled={saving}
                    onClick={() => onChangeDraft(toggleIdSelection(draftUserIds, person.id))}
                  >
                    {selected ? "移除" : "授权"}
                  </Button>
                </li>
              );
            })}
          </ItemList>
        </div>
      )}
    </section>
  );
}
