import { bind, fail, type AnyRouteBinding } from "@nexus/http-kit";
import type { Context } from "hono";
import type { AppEnv } from "@nexus/http-kit";
import {
  createAssistantRoute,
  deleteAssistantRoute,
  listAssistantConfigsRoute,
  probeAssistantRoute,
  updateAssistantRoute,
} from "./routes-assistants.ts";
import type { SessionsService } from "./service.ts";
import type { Caller } from "./shared.ts";

/**
 * 助手管理五条路由的绑定（设计 04b「契约」，2026-12-02 T-0067）：结果翻话在这里，装配在 index.ts
 * （铁律 8 拆文件，同沙盒四条与收起一条）。管理路由是 admin 级，访问闸拦在处理函数之前（403 auth_forbidden），
 * 这里不再判一次。找不到回 not_found（404）；形状不合回 invalid_request（400），话用规则给的那句。
 * 请求体已按路由声明验过（严格对象，多一个键 400）；这里只把可带的键原样交给用例——逐字段的规则（长度、
 * 控制字符、凭据样式、适配器用不上的键）在用例里对合并后的整体判，所以 400 的话是规则给的、带字段名。
 */

const NOT_FOUND_MESSAGE = "没有这个助手";

export interface AssistantBindingsIo {
  service: SessionsService;
  caller(c: Context<AppEnv>): Caller;
  traceId(c: Context<AppEnv>): string | undefined;
}

export function assistantBindings(io: AssistantBindingsIo): AnyRouteBinding[] {
  const notFound = (c: Context<AppEnv>) => fail(c, 404, "not_found", NOT_FOUND_MESSAGE);
  const invalid = (c: Context<AppEnv>, result: { field: string; reason: string }) =>
    fail(c, 400, "invalid_request", result.reason, { field: result.field });
  return [
    bind(listAssistantConfigsRoute, async (c) =>
      c.json({ assistants: await io.service.listAssistantConfigs() }, 200),
    ),
    bind(createAssistantRoute, async (c) => {
      const result = await io.service.createAssistant(
        io.caller(c),
        c.req.valid("json"),
        io.traceId(c),
      );
      if (result.kind === "ok") return c.json({ assistant: result.assistant }, 201);
      if (result.kind === "taken")
        return fail(c, 409, "sessions_assistant_taken", "这个编号已经被占用了，换一个");
      return invalid(c, result);
    }),
    bind(updateAssistantRoute, async (c) => {
      const { assistantId } = c.req.valid("param");
      const result = await io.service.updateAssistant(
        io.caller(c),
        assistantId,
        c.req.valid("json"),
        io.traceId(c),
      );
      if (result.kind === "ok") return c.json({ assistant: result.assistant }, 200);
      if (result.kind === "not_found") return notFound(c);
      return invalid(c, result);
    }),
    bind(deleteAssistantRoute, async (c) => {
      const { assistantId } = c.req.valid("param");
      const result = await io.service.deleteAssistant(io.caller(c), assistantId, io.traceId(c));
      if (result.kind === "ok") return c.json({ ok: true }, 200);
      if (result.kind === "in_use")
        return fail(
          c,
          409,
          "sessions_assistant_in_use",
          "还有没收起的会话在用这个助手，先收起它们",
        );
      return notFound(c);
    }),
    bind(probeAssistantRoute, async (c) => {
      const { assistantId } = c.req.valid("param");
      const result = await io.service.probeAssistant(assistantId, io.traceId(c));
      if (result.kind === "not_found") return notFound(c);
      if (result.kind === "ok")
        return c.json({ ok: true, latencyMs: result.latencyMs, reply: result.reply }, 200);
      return c.json({ ok: false, reason: result.reason }, 200);
    }),
  ];
}
