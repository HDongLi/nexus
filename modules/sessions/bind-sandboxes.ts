import { bind, fail, type AnyRouteBinding } from "@nexus/http-kit";
import type { Context } from "hono";
import {
  createSandboxRoute,
  discardSandboxRoute,
  listSandboxesRoute,
  mergeSandboxRoute,
} from "./routes-sandbox.ts";
import type { SessionsService } from "./service.ts";
import { toSandbox } from "./views.ts";
import type { Caller } from "./shared.ts";

/**
 * 沙盒四条路由的处理函数绑定（设计 04「契约」的回应语义）。拆出这个文件只因为铁律 8 的行数上限：
 * 绑定的装配在 index.ts，沙盒这四条的「结果翻话」在这里。看不见和不存在回同一句话、同一个码（A-05）。
 */

export interface SandboxBindingIo {
  service: SessionsService;
  caller: (c: Context) => Caller;
  notFound: (c: Context) => Response;
  traceId: (c: Context) => string | undefined;
  /** 在役沙盒的配额（A-45），清单原样回显。 */
  quota: number;
}

export function sandboxBindings(io: SandboxBindingIo): AnyRouteBinding[] {
  return [
    bind(createSandboxRoute, async (c) => {
      const result = await io.service.createSandbox(
        io.caller(c),
        c.req.valid("param").projectId,
        c.req.valid("json"),
        io.traceId(c),
      );
      if (result.kind === "created") return c.json({ sandbox: toSandbox(result.view) }, 201);
      if (result.kind === "existing") return c.json({ sandbox: toSandbox(result.view) }, 200);
      if (result.kind === "name_taken") {
        return fail(
          c,
          409,
          "sessions_name_taken",
          "这个名字被一个已合入的沙盒占着：先废弃它，或者换一个",
        );
      }
      if (result.kind === "quota_exceeded") {
        return fail(c, 409, "sessions_quota_exceeded", "在役的沙盒到配额了，合入或废弃一个再建");
      }
      if (result.kind === "assistant_unknown") {
        return fail(c, 400, "invalid_request", "没有这个助手编号");
      }
      if (result.kind === "source_session_invalid") {
        return fail(c, 400, "invalid_request", "关联的讨论会话不存在或不属于该工程");
      }
      if (result.kind === "assistant_unavailable") {
        return fail(c, 409, "sessions_assistant_unavailable", "要用的助手现在用不了");
      }
      return io.notFound(c);
    }),
    bind(listSandboxesRoute, async (c) => {
      const views = await io.service.listSandboxes(io.caller(c), c.req.valid("param").projectId);
      if (views === undefined) return io.notFound(c);
      return c.json({ sandboxes: views.map(toSandbox), quota: io.quota }, 200);
    }),
    bind(mergeSandboxRoute, async (c) => {
      const { projectId, sandboxId } = c.req.valid("param");
      const result = await io.service.mergeSandbox(
        io.caller(c),
        projectId,
        sandboxId,
        io.traceId(c),
      );
      if (result.kind === "ok") return c.json({ sandbox: toSandbox(result.view) }, 200);
      if (result.kind === "nothing_to_merge") {
        return fail(
          c,
          409,
          "sessions_sandbox_nothing_to_merge",
          "这个沙盒没有未合入的提交（或者已经合入、废弃）",
        );
      }
      if (result.kind === "busy") {
        return fail(c, 409, "sessions_sandbox_busy", "沙盒的代理正在干活，等这一轮做完再合入");
      }
      if (result.kind === "conflict") {
        return fail(
          c,
          409,
          "sessions_sandbox_conflict",
          `合入撞上了冲突，默认分支没动。${result.dispatchNote}`,
          { commits: result.commits },
        );
      }
      if (result.kind === "not_found") return io.notFound(c);
      return fail(
        c,
        500,
        "sessions_merge_failed",
        "合入没有做成，默认分支没有动。稍后再试；还不行就带上请求号找管理员",
      );
    }),
    bind(discardSandboxRoute, async (c) => {
      const { projectId, sandboxId } = c.req.valid("param");
      const result = await io.service.discardSandbox(
        io.caller(c),
        projectId,
        sandboxId,
        c.req.valid("json"),
        io.traceId(c),
      );
      if (result.kind === "ok") return c.json({ ok: true }, 200);
      if (result.kind === "unmerged") {
        return fail(
          c,
          409,
          "sessions_sandbox_unmerged",
          "沙盒里还有没进默认分支的提交或没提交的改动：确认不要了，就带上 force 再废弃一次",
          { commits: result.commits, dirty: result.dirty },
        );
      }
      return io.notFound(c);
    }),
  ];
}
