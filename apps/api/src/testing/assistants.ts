import type { DatabaseHandle } from "@nexus/db";
import { createSessionsRepo, type SessionsRepo } from "@nexus/sessions";
import { sql } from "drizzle-orm";
import { loginAs, seedUser, type Reply, type TestApp } from "./kit.ts";
import { FAKE_ASSISTANT } from "./sessions.ts";

/**
 * 助手管理集成测试的公用件（2026-12-02 T-0067，设计 04b）：路径、直读助手表、回应里的一条、管理员登录。
 * 只有集成测试（*.integration.test.ts）会 import 它。三个文件共用：管理的一生、试一下与按名字透传、种子。
 */

export { FAKE_ASSISTANT as FAKE };

/** 一个只在测试里出现的已知串，当「按名字透传的环境变量的值」：任何响应、事件、日志里都不许出现。 */
export const KNOWN = "zq-known-pass-through-7f3a9c";
export const ENV_NAME = "ZQ_PROBE_TOKEN";

export const A = {
  list: "/api/v1/assistants",
  configs: "/api/v1/assistants/config",
  one: (id: string): string => `/api/v1/assistants/${id}`,
  probe: (id: string): string => `/api/v1/assistants/${id}/probe`,
} as const;

export const ADMIN_PASSWORD = "assistants-admin-pw";

/** AssistantConfig 的十五个键（2026-12-10 T-0113 §5.1 增 skills 与 mcpServers）。 */
export const CONFIG_KEYS = [
  "id",
  "name",
  "adapter",
  "command",
  "env",
  "envNames",
  "model",
  "effort",
  "resume",
  "isDefault",
  "available",
  "createdAt",
  "updatedAt",
  "skills",
  "mcpServers",
].sort();

/** 直读助手表的一行。 */
export interface AssistantRow {
  id: string;
  name: string;
  adapter: string;
  command: unknown;
  env: unknown;
  env_names: unknown;
  model: string;
  effort: string;
  resume: boolean;
  is_default: boolean;
  created_by_id: string | null;
}

export async function assistantRows(db: DatabaseHandle["db"]): Promise<AssistantRow[]> {
  const rows = await db.execute(
    sql`select id, name, adapter, command, env, env_names, model, effort, resume, is_default, created_by_id from assistants order by created_at, id`,
  );
  return rows.rows as unknown as AssistantRow[];
}

/** 回应里的 assistant（十三个键）。 */
export interface Shape {
  id: string;
  name: string;
  adapter: string;
  command: string[];
  env: Record<string, string>;
  envNames: string[];
  model: string;
  effort: string;
  resume: boolean;
  isDefault: boolean;
  available: boolean;
  createdAt: string;
  updatedAt: string;
}

export const shapeOf = (reply: Reply): Shape => {
  const assistant = (reply.body as { assistant?: Shape } | undefined)?.assistant;
  if (assistant === undefined)
    throw new Error(`回应里没有 assistant：${String(reply.status)} ${JSON.stringify(reply.body)}`);
  return assistant;
};

export const keysOf = (value: object): string[] => Object.keys(value).sort();

/** 400 的话是哪个字段：规则给的在 details.field；路由声明那一层（zod）拦下的在 details.issues[].path（数组元素是 command.1 这种，取头一段）。 */
export const fieldOf = (reply: Reply): string | undefined => {
  const details = reply.error?.details as
    | { field?: string; issues?: Array<{ path: string }> }
    | undefined;
  return (details?.field ?? details?.issues?.[0]?.path)?.split(".")[0];
};

/** 管理员只种一次（用户名全库唯一），cookie 缓存；每个文件各自取。调用方负责 db 是那个共用的库。 */
export function adminLogin(db: DatabaseHandle["db"], app: TestApp["app"]) {
  let cookie: string | undefined;
  let id: string | undefined;
  return {
    async cookie(): Promise<string> {
      if (cookie !== undefined) return cookie;
      const user = await seedUser(db, {
        username: "assistants-admin",
        password: ADMIN_PASSWORD,
        isAdmin: true,
      });
      id = user.id;
      cookie = (await loginAs(app, user.username, ADMIN_PASSWORD)).cookie;
      return cookie;
    },
    async id(): Promise<string> {
      if (id === undefined) await this.cookie();
      return id ?? "";
    },
  };
}

/** 仓储桩：助手表的某个写方法真写之后抛错（事务回滚，规格 A-69 的验收）。其余照真仓储。 */
export function assistantRepoThatThrowsAfter(
  method: "insert" | "update" | "delete" | "setDefault",
): SessionsRepo {
  const real = createSessionsRepo();
  const boom = async (): Promise<never> => {
    throw new Error("桩：写入之后抛错");
  };
  const repo = { ...real };
  if (method === "insert") {
    repo.insert = async (...args: Parameters<typeof real.insert>) => {
      await real.insert(...args);
      return boom();
    };
  } else if (method === "update") {
    repo.update = async (...args: Parameters<typeof real.update>) => {
      await real.update(...args);
      return boom();
    };
  } else if (method === "setDefault") {
    repo.setDefault = async (...args: Parameters<typeof real.setDefault>) => {
      await real.setDefault(...args);
      return boom();
    };
  } else {
    repo.delete = async (...args: Parameters<typeof real.delete>) => {
      await real.delete(...args);
      return boom();
    };
  }
  return repo;
}
