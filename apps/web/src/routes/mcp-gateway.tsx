import {
  Button,
  Notice,
  PageBody,
  PageHeader,
  Panel,
  SelectInput,
  buttonClass,
  cn,
} from "@nexus/ui-kit";
import { Link, createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import { FolderGit2, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { GlobalCatalogPanel } from "../components/mcp-gateway/global-catalog-panel.tsx";
import { ProjectBindingsPanel } from "../components/mcp-gateway/project-bindings-panel.tsx";
import { ProjectCustomPanel } from "../components/mcp-gateway/project-custom-panel.tsx";
import { ProjectTokensPanel } from "../components/mcp-gateway/project-tokens-panel.tsx";
import { faceModeQuery, useFaceMode } from "../lib/face-mode.ts";
import {
  parseMcpGatewaySearch,
  type McpGatewaySearch,
  type McpGatewayTab,
} from "../lib/mcp-gateway.ts";
import { displayNameOf } from "../lib/projects.ts";
import { useCurrentUser } from "../lib/session.ts";
import { useAdministeredProjects } from "../lib/use-administered-projects.ts";
import { useMcpGateway } from "../lib/use-mcp-gateway.ts";

const PAGE_DESC = "两级确定性 Skill 与远端 MCP 安全装配、服务端密钥代持及外部 AI 接入网关";
const VIEW_TABS = [
  { id: "project", label: "工程能力与外部接入" },
  { id: "catalog", label: "全局可信目录" },
] as const;

/**
 * 统一 Skill & MCP 反向代理安全网关管理台 `/mcp-gateway`（2026-12-11 T-0128，设计 §7.1–§7.3；严守单文件 ≤ 300 行）。
 */
export const Route = createFileRoute("/mcp-gateway")({
  beforeLoad: async ({ context }) => {
    const mode = await context.queryClient.ensureQueryData(faceModeQuery);
    if (mode === "prod") throw redirect({ to: "/apps", replace: true });
  },
  validateSearch: (search: Record<string, unknown>): McpGatewaySearch =>
    parseMcpGatewaySearch(search),
  head: () => ({ meta: [{ title: "能力网关 · nexus" }] }),
  component: McpGatewayRoute,
});

function McpGatewayRoute() {
  const faceMode = useFaceMode();
  if (faceMode === "prod") return null;
  return <McpGatewayGate />;
}

function McpGatewayGate() {
  const me = useCurrentUser();
  const administered = useAdministeredProjects();

  if (me.data === undefined || (!me.data.isAdmin && administered.loading)) {
    return (
      <>
        <PageHeader title="能力网关" description={PAGE_DESC} />
        <PageBody wide>
          <Panel>
            <p className="text-ink-2">正在确认身份与管辖工程权限……</p>
          </Panel>
        </PageBody>
      </>
    );
  }

  if (!me.data.isAdmin && !administered.hasAnyAdministeredProject) {
    return (
      <>
        <PageHeader title="能力网关" description={PAGE_DESC} />
        <PageBody wide>
          <Panel title="尚未管辖任何工程">
            <div className="space-y-4">
              <p className="text-ink-2">
                新建工程后你将自动成为该工程管理员，即可在此装配工程专属 Skill、MCP 服务与外部 AI
                接入令牌。
              </p>
              <div>
                <Link to="/projects" className={buttonClass({ variant: "default" })}>
                  <FolderGit2 />
                  前往工程页新建工程
                </Link>
              </div>
            </div>
          </Panel>
        </PageBody>
      </>
    );
  }

  return (
    <McpGatewayWorkspace
      isSystemAdmin={me.data.isAdmin}
      administeredIds={administered.projectIds}
    />
  );
}

function McpGatewayWorkspace({
  isSystemAdmin,
  administeredIds,
}: {
  isSystemAdmin: boolean;
  administeredIds: readonly string[];
}) {
  const search = Route.useSearch();
  const navigate = useNavigate();
  const [activeTab, setActiveTab] = useState<McpGatewayTab>("project");
  const effectiveTab: McpGatewayTab = isSystemAdmin ? activeTab : "project";

  const model = useMcpGateway({
    isSystemAdmin,
    administeredProjectIds: administeredIds,
    requestedProjectId: search.project,
  });

  useEffect(() => {
    if (!model.projectsLoaded || search.project === undefined) return;
    if (model.selectedProjectId === null) {
      void navigate({ to: "/mcp-gateway", search: {}, replace: true });
    } else if (search.project !== model.selectedProjectId) {
      void navigate({
        to: "/mcp-gateway",
        search: { project: model.selectedProjectId },
        replace: true,
      });
    }
  }, [model.projectsLoaded, model.selectedProjectId, navigate, search.project]);

  const proj = model.selectedProject;

  return (
    <>
      <PageHeader
        title="能力网关"
        description={PAGE_DESC}
        actions={
          <Button variant="ghost" size="icon-sm" aria-label="刷新" onClick={model.refreshAll}>
            <RefreshCw />
          </Button>
        }
      />

      <PageBody wide>
        {isSystemAdmin ? (
          <div
            role="tablist"
            aria-label="能力网关管理视图"
            className="grid w-full grid-cols-1 gap-1 rounded-control bg-fill p-1 sm:inline-grid sm:w-auto sm:grid-cols-2"
          >
            {VIEW_TABS.map((tab) => {
              const selected = effectiveTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => setActiveTab(tab.id)}
                  className={cn(
                    "flex h-9 items-center justify-center rounded-control px-4 text-ui outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50",
                    selected
                      ? "border border-border bg-card font-medium text-foreground"
                      : "border border-transparent text-ink-2 hover:text-foreground",
                  )}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>
        ) : null}

        {effectiveTab === "catalog" && isSystemAdmin ? (
          <GlobalCatalogPanel
            skills={model.catalogSkills}
            servers={model.catalogServers}
            catalogFailure={model.catalogFailure}
            onCreateSkill={model.createGlobalSkill}
            onUpdateSkill={model.updateGlobalSkill}
            onDeleteSkill={model.deleteGlobalSkill}
            onCreateServer={model.createGlobalServer}
            onUpdateServer={model.updateGlobalServer}
            onDeleteServer={model.deleteGlobalServer}
          />
        ) : (
          <div className="space-y-4">
            {model.projectsFailure !== null ? (
              <Notice
                tone="error"
                title={model.projectsFailure.title}
                requestId={model.projectsFailure.requestId}
              >
                {model.projectsFailure.detail}
              </Notice>
            ) : null}

            <Panel>
              {model.projectsLoading ? (
                <p className="text-ink-2">正在加载可管辖工程清单……</p>
              ) : model.manageableProjects.length === 0 ? (
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <p className="text-ink-2">
                    当前还没有可管理的工程。新建工程后即可按工程配置能力与签发接入令牌。
                  </p>
                  <Link
                    to="/projects"
                    className={buttonClass({ variant: "secondary", size: "sm" })}
                  >
                    <FolderGit2 />
                    前往工程页
                  </Link>
                </div>
              ) : (
                <div className="max-w-md">
                  <SelectInput
                    label="当前管辖工程"
                    value={model.selectedProjectId ?? ""}
                    onChange={(e) =>
                      void navigate({
                        to: "/mcp-gateway",
                        search: { project: e.target.value },
                        replace: true,
                      })
                    }
                  >
                    {model.manageableProjects.map((item) => (
                      <option key={item.id} value={item.id}>
                        {displayNameOf(item)} ({item.slug})
                      </option>
                    ))}
                  </SelectInput>
                </div>
              )}
            </Panel>

            {model.capabilitiesFailure !== null ? (
              <Notice
                tone="error"
                title={model.capabilitiesFailure.title}
                requestId={model.capabilitiesFailure.requestId}
              >
                {model.capabilitiesFailure.detail}
              </Notice>
            ) : null}

            {proj !== null && model.capabilitiesLoading && model.capabilities === undefined ? (
              <Panel>
                <p className="text-ink-2">正在加载工程能力快照……</p>
              </Panel>
            ) : null}

            {proj !== null && model.capabilities !== undefined ? (
              <>
                <ProjectBindingsPanel
                  key={`bind-${proj.id}`}
                  projectId={proj.id}
                  catalogSkills={model.catalogSkills}
                  catalogServers={model.catalogServers}
                  capabilities={model.capabilities}
                  onSaveBindings={model.setBindings}
                />
                <ProjectCustomPanel
                  key={`custom-${proj.id}`}
                  projectId={proj.id}
                  customSkills={model.capabilities.customSkills}
                  customServers={model.capabilities.customServers}
                  onCreateSkill={model.createProjectSkill}
                  onUpdateSkill={model.updateProjectSkill}
                  onDeleteSkill={model.deleteProjectSkill}
                  onCreateServer={model.createProjectServer}
                  onUpdateServer={model.updateProjectServer}
                  onDeleteServer={model.deleteProjectServer}
                />
                <ProjectTokensPanel
                  key={`tokens-${proj.id}`}
                  projectId={proj.id}
                  projectSlug={proj.slug}
                  tokens={model.tokens}
                  tokensFailure={model.tokensFailure}
                  onIssueToken={model.issueToken}
                  onRevokeToken={model.revokeToken}
                />
              </>
            ) : null}
          </div>
        )}
      </PageBody>
    </>
  );
}
