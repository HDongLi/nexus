import { Button, Dialog, Notice } from "@nexus/ui-kit";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api, callApi } from "../../lib/api.ts";
import { firstFailure, type Explanation } from "../../lib/failure.ts";
import { explainProjectAclFailure } from "../../lib/project-acl.ts";
import { displayNameOf, type Project } from "../../lib/projects.ts";
import { administeredProjectsKey } from "../../lib/use-administered-projects.ts";
import { useBridgeSyncedUsers } from "../../lib/use-bridge-status.ts";
import { useEndpoint } from "../../lib/use-endpoint.ts";
import { ProjectAdminsSection } from "./project-admins-section.tsx";
import { ProjectCollaboratorsSection } from "./project-collaborators-section.tsx";

export interface ProjectTeamDrawerProps {
  project: Pick<Project, "id" | "slug" | "displayName" | "avatar">;
  isSystemAdmin: boolean;
  onClose: () => void;
  onSessionExpired: () => void;
}

/**
 * `Dev` 面「协作与权限」右侧抽屉（2026-12-10 T-0116，设计 2A §8.1.2）：
 * 组合研发协作者（`PUT .../collaborators`）与工程管理员（`PUT .../admins`）两大治理区块。
 */
export function ProjectTeamDrawer({
  project,
  isSystemAdmin,
  onClose,
  onSessionExpired,
}: ProjectTeamDrawerProps) {
  const queryClient = useQueryClient();
  const projectId = project.id;

  const peopleQuery = useEndpoint(["people"], () => api.GET("/api/v1/people"));
  const syncedUsers = useBridgeSyncedUsers();
  const collabQuery = useEndpoint(["projects", "collaborators", projectId], () =>
    api.GET("/api/v1/projects/{projectId}/collaborators", { params: { path: { projectId } } }),
  );
  const adminsQuery = useEndpoint(["projects", "admins", projectId], () =>
    api.GET("/api/v1/projects/{projectId}/admins", { params: { path: { projectId } } }),
  );

  const [initialized, setInitialized] = useState(false);
  const [serverAdminIds, setServerAdminIds] = useState<string[]>([]);
  const [draftAdminIds, setDraftAdminIds] = useState<string[]>([]);
  const [serverEditorIds, setServerEditorIds] = useState<string[]>([]);
  const [draftEditorIds, setDraftEditorIds] = useState<string[]>([]);

  const [savingCollab, setSavingCollab] = useState(false);
  const [savingAdmins, setSavingAdmins] = useState(false);
  const [collabFailure, setCollabFailure] = useState<Explanation | null>(null);
  const [adminsFailure, setAdminsFailure] = useState<Explanation | null>(null);
  const [collabSaved, setCollabSaved] = useState(false);
  const [adminsSaved, setAdminsSaved] = useState(false);

  const collabOk = collabQuery.data?.ok === true ? collabQuery.data.data : undefined;
  const adminsOk = adminsQuery.data?.ok === true ? adminsQuery.data.data : undefined;
  const people = peopleQuery.data?.ok === true ? peopleQuery.data.data.people : undefined;

  useEffect(() => {
    if (initialized || collabOk === undefined || adminsOk === undefined) return;
    setServerAdminIds(adminsOk.userIds);
    setDraftAdminIds(adminsOk.userIds);
    setServerEditorIds(collabOk.editorUserIds);
    setDraftEditorIds(collabOk.editorUserIds);
    setInitialized(true);
  }, [initialized, collabOk, adminsOk]);

  const busy = savingCollab || savingAdmins;
  const loadFailure = firstFailure(peopleQuery.data, collabQuery.data, adminsQuery.data);
  const loading =
    !initialized && (peopleQuery.isPending || collabQuery.isPending || adminsQuery.isPending);

  const saveCollaborators = async (): Promise<void> => {
    if (busy) return;
    setCollabFailure(null);
    setCollabSaved(false);
    setSavingCollab(true);
    const result = await callApi(() =>
      api.PUT("/api/v1/projects/{projectId}/collaborators", {
        params: { path: { projectId } },
        body: { userIds: draftEditorIds },
      }),
    );
    setSavingCollab(false);
    if (!result.ok) {
      if (result.failure.code === "auth_required") {
        onSessionExpired();
        return;
      }
      setCollabFailure(explainProjectAclFailure(result.failure, result.details));
      return;
    }
    setServerAdminIds(result.data.adminUserIds);
    setServerEditorIds(result.data.editorUserIds);
    setDraftEditorIds(result.data.editorUserIds);
    setCollabSaved(true);
    void queryClient.invalidateQueries({ queryKey: ["projects", "collaborators", projectId] });
  };

  const saveAdmins = async (): Promise<void> => {
    if (busy || !isSystemAdmin || draftAdminIds.length === 0) return;
    setAdminsFailure(null);
    setAdminsSaved(false);
    setSavingAdmins(true);
    const result = await callApi(() =>
      api.PUT("/api/v1/projects/{projectId}/admins", {
        params: { path: { projectId } },
        body: { userIds: draftAdminIds },
      }),
    );
    setSavingAdmins(false);
    if (!result.ok) {
      if (result.failure.code === "auth_required") {
        onSessionExpired();
        return;
      }
      setAdminsFailure(explainProjectAclFailure(result.failure, result.details));
      return;
    }
    const nextAdminSet = new Set(result.data.userIds);
    setServerAdminIds(result.data.userIds);
    setDraftAdminIds(result.data.userIds);
    setServerEditorIds((prev) => prev.filter((id) => !nextAdminSet.has(id)));
    setDraftEditorIds((prev) => prev.filter((id) => !nextAdminSet.has(id)));
    setAdminsSaved(true);
    void queryClient.invalidateQueries({ queryKey: ["projects", "admins", projectId] });
    void queryClient.invalidateQueries({ queryKey: ["projects", "collaborators", projectId] });
    void queryClient.invalidateQueries({ queryKey: [...administeredProjectsKey] });
  };

  return (
    <Dialog
      title={`协作与权限 · ${displayNameOf(project)}`}
      description={`工程短名 ${project.slug}`}
      onClose={busy ? () => undefined : onClose}
      className="my-0 mr-0 ml-auto max-h-dvh max-w-lg p-2 sm:p-4"
      footer={
        <Button variant="secondary" onClick={onClose} disabled={busy}>
          关闭
        </Button>
      }
    >
      <div className="space-y-4">
        {loadFailure !== null ? (
          <Notice tone="error" title={loadFailure.title} requestId={loadFailure.requestId}>
            {loadFailure.detail}
          </Notice>
        ) : null}

        {loading ? <p className="text-ink-2">正在加载协作与权限名单……</p> : null}

        {initialized ? (
          <>
            <ProjectCollaboratorsSection
              people={people}
              syncedByUserId={syncedUsers.syncedByUserId}
              serverAdminIds={serverAdminIds}
              serverEditorIds={serverEditorIds}
              draftEditorIds={draftEditorIds}
              busy={busy}
              savingCollab={savingCollab}
              submitFailure={collabFailure}
              savedNotice={collabSaved}
              onChangeDraft={(next) => {
                setCollabSaved(false);
                setDraftEditorIds(next);
              }}
              onSaveCollaborators={saveCollaborators}
            />

            <ProjectAdminsSection
              people={people}
              syncedByUserId={syncedUsers.syncedByUserId}
              serverAdminIds={serverAdminIds}
              draftAdminIds={draftAdminIds}
              isSystemAdmin={isSystemAdmin}
              busy={busy}
              savingAdmins={savingAdmins}
              submitFailure={adminsFailure}
              savedNotice={adminsSaved}
              onChangeDraft={(next) => {
                setAdminsSaved(false);
                setDraftAdminIds(next);
              }}
              onSaveAdmins={saveAdmins}
            />
          </>
        ) : null}
      </div>
    </Dialog>
  );
}
