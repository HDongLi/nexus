import { bind, fail, type AnyRouteBinding } from "@nexus/http-kit";
import type { Context } from "hono";
import { archiveSessionRoute } from "./routes-core.ts";
import type { SessionsService } from "./service.ts";
import { toSession } from "./views.ts";
import type { Caller } from "./shared.ts";

/**
 * 收起那条路由的处理函数绑定（2026-12-01 T-0065，规格 A-75 到 A-77）。拆出这个文件只因为铁律 8 的行数上限
 * （index.ts 贴着 400 行，同 bind-sandboxes.ts 的理由）：绑定的装配在 index.ts，结果翻话在这里。
 * 看不见和不存在回同一句话、同一个码（A-05）；两个 409 的人话照规格错误码表「什么时候」那一栏。
 */
export interface ArchiveBindingIo {
  service: SessionsService;
  caller: (c: Context) => Caller;
  notFound: (c: Context) => Response;
  traceId: (c: Context) => string | undefined;
}

export function archiveBindings(io: ArchiveBindingIo): AnyRouteBinding[] {
  return [
    bind(archiveSessionRoute, async (c) => {
      const { projectId, sessionId } = c.req.valid("param");
      const result = await io.service.archiveSession(
        io.caller(c),
        projectId,
        sessionId,
        io.traceId(c),
      );
      if (result.kind === "ok") return c.json({ session: toSession(result.session) }, 200);
      if (result.kind === "main_session") {
        return fail(c, 409, "sessions_main_session", "主会话每个工程恰有一个，不能收起");
      }
      if (result.kind === "sandbox_session") {
        return fail(
          c,
          409,
          "sessions_sandbox_session",
          "沙盒会话跟着沙盒走：废弃它的沙盒时才会收起",
        );
      }
      return io.notFound(c);
    }),
  ];
}
