import {
  Button,
  Dialog,
  ItemAvatar,
  ItemList,
  ItemMain,
  Notice,
  StatusBadge,
  cn,
} from "@nexus/ui-kit";
import { useEffect, useMemo, useState } from "react";
import { api, callApi } from "../../lib/api.ts";
import { firstFailure, type Explanation } from "../../lib/failure.ts";
import { portalDisplayName, type ProdAdminApp } from "../../lib/portal.ts";
import {
  explainProjectAclFailure,
  sameIdSet,
  toggleIdSelection,
  type ProjectAccessUpdateResult,
} from "../../lib/project-acl.ts";
import { useEndpoint } from "../../lib/use-endpoint.ts";
import { avatarLetter } from "../account-menu.tsx";
import { ProdDirectUsersSection } from "./prod-direct-users-section.tsx";

export interface ProdProjectAccessSheetProps {
  app: ProdAdminApp;
  onSaved: (projectId: string, updated: ProjectAccessUpdateResult) => void;
  onClose: () => void;
  onSessionExpired: () => void;
}

/**
 * 生产管理台单工程「访问授权」抽屉（2026-12-10 T-0116，设计 2A §5.1、§8.1.3）：
 * 支持勾选访问用户组（`availableGroups`）与搜索多选直接访问用户（`GET /api/v1/people` → `role = 'viewer'`），
 * 提交 `PUT /api/v1/projects/{projectId}/access` 后立即刷新生产管理台与大厅覆盖态。
 */
export function ProdProjectAccessSheet({
  app,
  onSaved,
  onClose,
  onSessionExpired,
}: ProdProjectAccessSheetProps) {
  const projectId = app.projectId;
  const title = portalDisplayName(app);

  const accessQuery = useEndpoint(["projects", "access", projectId], () =>
    api.GET("/api/v1/projects/{projectId}/access", { params: { path: { projectId } } }),
  );
  const peopleQuery = useEndpoint(["people"], () => api.GET("/api/v1/people"));

  const [initialized, setInitialized] = useState(false);
  const [serverGroupIds, setServerGroupIds] = useState<string[]>([]);
  const [draftGroupIds, setDraftGroupIds] = useState<string[]>([]);
  const [serverUserIds, setServerUserIds] = useState<string[]>([]);
  const [draftUserIds, setDraftUserIds] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [submitFailure, setSubmitFailure] = useState<Explanation | null>(null);

  const accessOk = accessQuery.data?.ok === true ? accessQuery.data.data : undefined;
  const people = peopleQuery.data?.ok === true ? peopleQuery.data.data.people : undefined;

  useEffect(() => {
    if (initialized || accessOk === undefined) return;
    setServerGroupIds(accessOk.groupIds);
    setDraftGroupIds(accessOk.groupIds);
    setServerUserIds(accessOk.userIds);
    setDraftUserIds(accessOk.userIds);
    setInitialized(true);
  }, [initialized, accessOk]);

  const loadFailure = firstFailure(accessQuery.data, peopleQuery.data);
  const loading = !initialized && (accessQuery.isPending || peopleQuery.isPending);
  const availableGroups = accessOk?.availableGroups ?? [];

  const draftGroupSet = useMemo(() => new Set(draftGroupIds), [draftGroupIds]);
  const dirty = useMemo(
    () => !sameIdSet(serverGroupIds, draftGroupIds) || !sameIdSet(serverUserIds, draftUserIds),
    [serverGroupIds, draftGroupIds, serverUserIds, draftUserIds],
  );

  const handleSave = async (): Promise<void> => {
    if (saving || !initialized) return;
    setSubmitFailure(null);
    setSaving(true);
    const result = await callApi(() =>
      api.PUT("/api/v1/projects/{projectId}/access", {
        params: { path: { projectId } },
        body: { groupIds: draftGroupIds, userIds: draftUserIds },
      }),
    );
    setSaving(false);
    if (!result.ok) {
      if (result.failure.code === "auth_required") {
        onSessionExpired();
        return;
      }
      setSubmitFailure(explainProjectAclFailure(result.failure, result.details));
      return;
    }
    onSaved(projectId, result.data);
    onClose();
  };

  return (
    <Dialog
      title={`访问授权 · ${title}`}
      description={`工程短名 ${app.slug}。仅授予应用大厅与边缘网关访问权，不授予研发编辑权。`}
      onClose={saving ? () => undefined : onClose}
      className="my-0 mr-0 ml-auto max-h-dvh max-w-lg p-2 sm:p-4"
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button
            disabled={saving || !initialized || !dirty}
            aria-busy={saving}
            onClick={() => void handleSave()}
          >
            {saving ? "正在保存……" : "保存访问授权"}
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        {loadFailure !== null ? (
          <Notice tone="error" title={loadFailure.title} requestId={loadFailure.requestId}>
            {loadFailure.detail}
          </Notice>
        ) : null}

        {submitFailure !== null ? (
          <Notice tone="error" title={submitFailure.title} requestId={submitFailure.requestId}>
            {submitFailure.detail}
          </Notice>
        ) : null}

        {loading ? <p className="text-ink-2">正在加载访问授权名单……</p> : null}

        {initialized ? (
          <>
            <section
              aria-label="访问用户组"
              className="space-y-2.5 rounded-card border border-border bg-card p-4"
            >
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h3 className="text-ui font-semibold text-foreground">访问用户组</h3>
                <span className="text-caption tabular-nums text-ink-3">
                  已选 {String(draftGroupIds.length)} / {String(availableGroups.length)}
                </span>
              </div>

              {availableGroups.length === 0 ? (
                <p className="text-ui text-ink-2">
                  当前还没有登记用户组，可在下方直接授权具体用户访问。
                </p>
              ) : (
                <div className="max-h-44 overflow-y-auto rounded-control border border-border p-1.5">
                  <ItemList aria-label="可选访问用户组清单">
                    {availableGroups.map((group) => {
                      const selected = draftGroupSet.has(group.id);
                      return (
                        <li
                          key={group.id}
                          className={cn(
                            "flex flex-wrap items-center gap-3 rounded-control px-3 py-2 transition-colors",
                            selected ? "bg-fill" : undefined,
                          )}
                        >
                          <ItemAvatar letter={avatarLetter(group.name)} />
                          <ItemMain
                            title={
                              <span className="inline-flex flex-wrap items-center gap-1.5">
                                <span>{group.name}</span>
                                {selected ? <StatusBadge tone="ok">已授权</StatusBadge> : null}
                              </span>
                            }
                            subtitle={`${String(group.memberCount)} 名成员`}
                          />
                          <Button
                            variant={selected ? "secondary" : "ghost"}
                            size="sm"
                            aria-pressed={selected}
                            disabled={saving}
                            onClick={() =>
                              setDraftGroupIds((prev) => toggleIdSelection(prev, group.id))
                            }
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

            <ProdDirectUsersSection
              people={people}
              draftUserIds={draftUserIds}
              saving={saving}
              onChangeDraft={setDraftUserIds}
            />
          </>
        ) : null}
      </div>
    </Dialog>
  );
}
