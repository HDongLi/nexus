import { rm } from "node:fs/promises";
import { join } from "node:path";
import { appendStandaloneEntry, type ResolvedDeps, type SessionsContext } from "./shared.ts";

/**
 * 重启对账的会话半边（规格 A-65、A-66、A-78）。设计 04 把它记在 supervisor.ts 名下；拆出这个文件只因为
 * 铁律 8 的行数上限。组合根在迁移之后、听端口之前按序调一次（设计 04「文件怎么分」）。
 */
export async function reconcileSessionsAtBoot(
  deps: ResolvedDeps,
  ctx: SessionsContext,
  publish: (sessionId: string, entry: unknown) => void,
): Promise<void> {
  /** 落一条平台写的系统条目：对账发的没有请求号，也不广播给谁（没有流开着）。 */
  const appendSystem = async (sessionId: string, text: string): Promise<void> => {
    const entry = await appendStandaloneEntry(deps, sessionId, {
      kind: "system",
      text,
      tool: "",
      callId: "",
      senderId: null,
      attachments: [],
      at: ctx.now(),
      truncated: false,
      delivered: true,
    });
    publish(sessionId, entry);
  };
  const actives = await deps.repo.listSessionsInStatuses(deps.db, ["starting", "running"]);
  for (const session of actives) {
    const at = ctx.now();
    await deps.repo.updateSession(deps.db, session.id, {
      status: "stopped",
      working: false,
      lastExitAt: at,
      lastExitCode: null,
      lastExitReason: "platform_restart",
    });
    await appendSystem(
      session.id,
      "平台重启过：代理当时正在处理的那一轮没有做完。发消息会重新拉起它。",
    );
    // 凭据全作废（A-25 的「随进程结束作废」在重启后也得成立，设计 04「进程」）。
    await deps.repo.deleteCredentialsOfSession(deps.db, session.id);
    // 没送达的消息各补一条说明，不自动重投（A-66）。
    for (const entry of await deps.repo.undeliveredUserEntries(deps.db, session.id)) {
      await appendSystem(
        session.id,
        `第 ${String(entry.seq)} 条消息没有送达：平台重启时它还在排队。要重发请再发一次。`,
      );
    }
    // 说会话的检出收回；下次启动按那时的默认分支重抽（A-15）。
    const workspaceDir = join(deps.projectsRoot, ".workspaces", session.id);
    await rm(workspaceDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * 启动对账的收起半边（2026-12-01 T-0065，规格 A-78）：沙盒已废弃、它的会话还没收起的，补记成收起。
 * 这些是 A-77 之前废弃的沙盒留下的——那时废弃不连带收起，会话一直留在清单里，页面上没有入口能清掉它。
 * 不发事件（规格明说；对账也没有请求号和操作者），不写轨迹；每行一句 UPDATE，没有要和它同生共死的写入。
 * 照 A-59 的清残：是后台例程，不是路由。排在会话半边之后调：在跑的残状态已经先置成 stopped。
 */
export async function reconcileArchivesAtBoot(
  deps: ResolvedDeps,
  ctx: SessionsContext,
): Promise<void> {
  const stale = await deps.repo.listUnarchivedOfDiscardedSandboxes(deps.db);
  for (const session of stale) {
    await deps.repo.updateSession(deps.db, session.id, { archivedAt: ctx.now() });
  }
  if (stale.length > 0) {
    deps.log.info?.({ count: stale.length }, "启动对账：已废弃沙盒的会话补记成收起");
  }
}
