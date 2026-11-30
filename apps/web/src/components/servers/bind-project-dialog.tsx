import { useQueryClient } from "@tanstack/react-query";
import { Button, Dialog, Notice, SelectInput } from "@nexus/ui-kit";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, callApi } from "../../lib/api.ts";
import type { Binding } from "../../lib/deploy.ts";
import { explainFailure, type Explanation } from "../../lib/failure.ts";
import { displayNameOf, type Project } from "../../lib/projects.ts";
import type { Server } from "../../lib/servers.ts";
import { useDelayedFlag } from "../../lib/use-delayed-flag.ts";

export interface BindProjectDialogProps {
  server: Server;
  /** 还没绑在这台上的工程（调用者看得见的）。 */
  candidates: readonly Project[];
  /** 绑成了（201 新建的、200 已有的都一样，规格 RL-22）：带回的那条交给页面画出来。 */
  onBound: (binding: Binding) => void;
  onClose: () => void;
  onSessionExpired: () => void;
}

/**
 * 把工程加进这台（规格 RL-22、RL-65；设计 06b「页面」，2026-11-30 T-0053）：管理员卡上的对话框，选一个工程、点「加进这台」。
 * 绑定不连服务器、不发任何东西：建出来的那条是「未发布」。失败在对话框里常显（不存在的工程 400、不是管理员 403）；
 * 全程不用浏览器原生对话框。
 */
export function BindProjectDialog({
  server,
  candidates,
  onBound,
  onClose,
  onSessionExpired,
}: BindProjectDialogProps) {
  const [projectId, setProjectId] = useState("");
  const [pending, setPending] = useState(false);
  const busy = useDelayedFlag(pending);
  const [failure, setFailure] = useState<Explanation | null>(null);
  // 在途的标记：按钮已经点了不能点，这里当场拒绝第二次，不等界面重画。
  const inFlight = useRef(false);
  const queryClient = useQueryClient();
  // 打开时把工程清单作废重取（2026-11-30 端到端实弹：这一页的清单只取一次，别处刚建的工程不在里面，
  // 对话框就错说「没有可加的工程」）。候选取的是此刻最新的清单，重取期间先画着旧的。
  useEffect(() => {
    void queryClient.invalidateQueries({ queryKey: ["projects", "list"] });
  }, [queryClient]);

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (inFlight.current || projectId === "") return;
    inFlight.current = true;
    setPending(true);
    setFailure(null);
    const result = await callApi(() =>
      api.POST("/api/v1/bindings", { body: { projectId, serverId: server.id } }),
    );
    inFlight.current = false;
    setPending(false);
    if (result.ok) {
      onBound(result.data.binding);
      return;
    }
    if (result.failure.code === "auth_required") {
      onSessionExpired();
      return;
    }
    setFailure(explainFailure(result.failure, result.details));
  };

  return (
    <Dialog
      title="把工程加进这台"
      description={`${server.name}：绑上之后，看得见这个工程也看得见这台的人就能发布。`}
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            取消
          </Button>
          <Button
            type="submit"
            form="bind-project-form"
            disabled={pending || candidates.length === 0}
            aria-busy={pending}
          >
            {busy ? "正在加…" : "加进这台"}
          </Button>
        </>
      }
    >
      <form
        id="bind-project-form"
        className="space-y-4"
        noValidate
        onSubmit={(e) => void submit(e)}
      >
        {failure ? (
          <Notice tone="error" title={failure.title} requestId={failure.requestId}>
            {failure.detail}
          </Notice>
        ) : null}
        {candidates.length === 0 ? (
          <p className="text-ink-2">没有可加的工程：你看得见的工程都绑在这台上了。</p>
        ) : (
          <SelectInput
            label="工程"
            value={projectId}
            onChange={(event) => setProjectId(event.target.value)}
          >
            <option value="">选一个工程</option>
            {candidates.map((project) => (
              <option key={project.id} value={project.id}>
                {displayNameOf(project)} · {project.slug}
              </option>
            ))}
          </SelectInput>
        )}
      </form>
    </Dialog>
  );
}
