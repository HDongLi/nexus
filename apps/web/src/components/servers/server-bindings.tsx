import { Button } from "@nexus/ui-kit";
import { Plus } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { Binding, Release } from "../../lib/deploy.ts";
import type { Project } from "../../lib/projects.ts";
import type { Server } from "../../lib/servers.ts";
import { useExpireSession } from "../../lib/session.ts";
import { BindingRow } from "./binding-row.tsx";
import { BindProjectDialog } from "./bind-project-dialog.tsx";

export interface ServerBindingsProps {
  server: Server;
  /** 绑在这台上的那几条（页面按服务器分好的，设计 06b「页面」：清单一次取全，不为绑定行再加一轮请求）。 */
  bindings: readonly Binding[];
  /** 每条绑定上一次发布，按绑定编号（lastReleaseId 非空的才有）。 */
  lastReleases: ReadonlyMap<string, Release>;
  projectNameOf: (projectId: string) => string;
  admin: boolean;
  /** 还没绑在这台上的工程：管理员加工程时选。工程清单还在取、取失败是 undefined。 */
  candidates: readonly Project[] | undefined;
  onStarted: (release: Release) => void;
  onBindingChanged: (binding: Binding) => void;
  onBindingRemoved: (bindingId: string) => void;
  onBound: (binding: Binding) => void;
}

/**
 * 一张服务器卡里的绑定行（规格 RL-65、RL-66；设计 06b「页面」，2026-11-30 T-0053）：插进 06a 留的 bindings 插槽。
 * 数据从页面递进来（页面按 serverId 把行分给各张卡），这里不取数；每行自己管自己的确认卡、在途状态和失败。
 * 管理员另有「加工程进这台」（对话框）；没有绑定时如实说一句。
 */
export function ServerBindings({
  server,
  bindings,
  lastReleases,
  projectNameOf,
  admin,
  candidates,
  onStarted,
  onBindingChanged,
  onBindingRemoved,
  onBound,
}: ServerBindingsProps) {
  const expire = useExpireSession();
  const [bindOpen, setBindOpen] = useState(false);
  const rows: ReactNode =
    bindings.length > 0 ? (
      <ul className="space-y-2" aria-label={`${server.name}上的工程`}>
        {bindings.map((binding) => (
          <BindingRow
            key={binding.id}
            binding={binding}
            projectName={projectNameOf(binding.projectId)}
            lastRelease={lastReleases.get(binding.id)}
            admin={admin}
            onStarted={onStarted}
            onChanged={onBindingChanged}
            onRemoved={onBindingRemoved}
          />
        ))}
      </ul>
    ) : (
      <p className="text-caption text-ink-3">还没有工程绑在这台上。</p>
    );
  return (
    <div className="mt-3">
      {rows}
      {admin ? (
        <div className="mt-2">
          <Button variant="ghost" size="sm" onClick={() => setBindOpen(true)}>
            <Plus />
            加工程进这台
          </Button>
        </div>
      ) : null}
      {bindOpen && admin ? (
        <BindProjectDialog
          server={server}
          candidates={candidates ?? []}
          // 绑成了先关对话框再把那条交给页面：2026-11-30 端到端实弹——只交给页面、不关的话，
          // 对话框留着不说「加好了」，候选清单里那个工程还消失了（它已经绑上了），看着像失败了。
          onBound={(binding) => {
            setBindOpen(false);
            onBound(binding);
          }}
          onClose={() => setBindOpen(false)}
          onSessionExpired={() => {
            setBindOpen(false);
            expire();
          }}
        />
      ) : null}
    </div>
  );
}
