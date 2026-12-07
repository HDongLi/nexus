import { Button } from "@nexus/ui-kit";
import { Send } from "lucide-react";
import { useState } from "react";
import { api } from "../../lib/api.ts";
import { useExpireSession } from "../../lib/session.ts";
import { useEndpoint } from "../../lib/use-endpoint.ts";
import { BatchDispatchDialog } from "../batch-dispatch/batch-dispatch-dialog.tsx";

export interface BatchDispatchSlotProps {
  defaultProjectId: string | null;
}

/**
 * D3 多工程批量派单接入槽位（DW-16、BD-12，2026-12-07）：
 * 复用 `["projects", "list"]` 缓存，仅对可见至少 1 个工程的用户在 `/dev` 页头渲染入口；
 * 按 ui-kit Dialog 契约用条件挂载控制开合，挂载阶段零批量派单请求。
 */
export function BatchDispatchSlot({ defaultProjectId }: BatchDispatchSlotProps) {
  const [open, setOpen] = useState(false);
  const expire = useExpireSession();
  const projectsQuery = useEndpoint(["projects", "list"], () => api.GET("/api/v1/projects"));
  const projects = projectsQuery.data?.ok === true ? projectsQuery.data.data.projects : [];

  if (projects.length === 0 && !open) return null;

  return (
    <>
      <Button variant="secondary" onClick={() => setOpen(true)}>
        <Send />
        批量派单
      </Button>
      {open ? (
        <BatchDispatchDialog
          defaultProjectId={defaultProjectId}
          projects={projects}
          onClose={() => setOpen(false)}
          onSessionExpired={() => {
            setOpen(false);
            expire();
          }}
        />
      ) : null}
    </>
  );
}
