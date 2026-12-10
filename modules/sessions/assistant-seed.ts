import { checkAssistant, type AssistantInput } from "./assistant-rules.ts";
import type { ResolvedDeps } from "./shared.ts";

/**
 * 助手的种子（设计 04b「和启动配置的关系」与待裁点 9，2026-12-02 T-0067）：启动配置 ASSISTANTS 退成初始种子——
 * 助手表是空的、配置非空，就灌一次；之后库是唯一来路，配置不再被读。
 *
 * 坏配置不许把平台启动挡住：逐条过规则，不合格的那一条跳过并记一行警告（带编号和原因），其余照灌，**不抛错**。
 * 这改了设计 04 的「不合法起不来」——那时环境变量是唯一来路，错了会话开不了；现在它只是首启的方便。
 * 种子灌进去的不发事件（没有操作者，启动时也没有请求号）。第一条合格的设成默认；创建人是空。
 *
 * 代价只有一条边（记进模块卡）：管理员把助手全删了再重启，环境变量里那份会回来；要它不回来就把环境变量也去掉。
 */

export type SeedOutcome =
  /** 表本来就不空：配置没读。 */
  { kind: "skipped"; existing: number } | { kind: "seeded"; inserted: number; skipped: number };

/** 从一条没校验过的 JSON 里取出规则要的那几个键（多的键不认：环境变量那份沿用旧形状，多写的键忽略）。 */
function inputOf(raw: unknown): AssistantInput | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const record = raw as Record<string, unknown>;
  const pick = (key: keyof AssistantInput): unknown => record[key];
  const str = (key: keyof AssistantInput): string | undefined => {
    const value = pick(key);
    return typeof value === "string" ? value : undefined;
  };
  const list = (key: keyof AssistantInput): string[] | undefined => {
    const value = pick(key);
    return Array.isArray(value) && value.every((item) => typeof item === "string")
      ? value
      : undefined;
  };
  const env = pick("env");
  return {
    id: str("id"),
    name: str("name"),
    adapter: str("adapter") as AssistantInput["adapter"],
    command: list("command"),
    env:
      typeof env === "object" && env !== null && !Array.isArray(env)
        ? (env as Record<string, string>)
        : undefined,
    envNames: list("envNames"),
    model: str("model"),
    effort: str("effort"),
    resume: typeof record.resume === "boolean" ? record.resume : undefined,
    isDefault: typeof record.isDefault === "boolean" ? record.isDefault : undefined,
    skills: list("skills"),
    mcpServers: Array.isArray(record.mcpServers)
      ? (record.mcpServers as AssistantInput["mcpServers"])
      : undefined,
  };
}

/**
 * 启动时调一次，排在迁移之后、对账之前。只读表空不空；不空记一行信息就回。
 * 每一条（含坏的那条）的编号能取就带进日志；命令、环境变量的值不进日志（A-68）。
 */
export async function seedAssistantsAtBoot(deps: ResolvedDeps): Promise<SeedOutcome> {
  const { db, repo, log } = deps;
  const seeds = deps.seedAssistants ?? [];
  if (seeds.length === 0) return { kind: "seeded", inserted: 0, skipped: 0 };
  const existing = await repo.count(db);
  if (existing > 0) {
    // 只有真有种子要忽略时才记这一行：没配启动配置就不必每次启动都说一句。
    log.info?.({ existing }, "助手表已有记录，忽略启动配置里的助手种子");
    return { kind: "skipped", existing };
  }
  let inserted = 0;
  let skipped = 0;
  const at = deps.now();
  const seen = new Set<string>();
  for (const raw of seeds) {
    const input = inputOf(raw);
    const label = typeof input?.id === "string" && input.id !== "" ? input.id : "(没有编号)";
    const skip = (info: Record<string, unknown>): void => {
      skipped += 1;
      log.warn({ seedId: label, ...info }, "启动配置里的助手种子不合格，跳过了");
    };
    if (
      input === undefined ||
      input.id === undefined ||
      !input.name ||
      (input.adapter !== "openhands" && !input.command)
    ) {
      skip({ reason: "不是对象，或缺编号、名字、命令" });
      continue;
    }
    if (seen.has(input.id)) {
      skip({ reason: "同一份配置里编号重复" });
      continue;
    }
    const checked = checkAssistant(input);
    if (checked.kind === "invalid") {
      skip({ field: checked.field, reason: checked.reason });
      continue;
    }
    seen.add(input.id);
    try {
      // 一条一个事务：坏的那一条不许连累别的（Postgres 里一条语句失败，整个事务就废了）。
      await db.transaction(async (tx) => {
        await repo.insert(tx, {
          id: input.id as string,
          ...checked.value,
          // 第一条合格的设成默认（设计 04b「和启动配置的关系」第 2 步）；种子自己的 isDefault 也认。
          isDefault: input.isDefault === true || (input.isDefault !== false && inserted === 0),
          createdById: null,
          createdAt: at,
          updatedAt: at,
        });
      });
      inserted += 1;
    } catch (err) {
      // 写不进去（库里已有同编号之类的）：按不合格跳过，启动不失败。
      skip({ err });
    }
  }
  if (skipped > 0) log.warn({ inserted, skipped }, "助手种子灌完了，有不合格的条目被跳过");
  else log.info?.({ inserted }, "助手种子灌进去了");
  return { kind: "seeded", inserted, skipped };
}
