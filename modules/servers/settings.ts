import { SERVER_UPDATED, type ServerUpdatedChanges } from "./events.ts";
import type { Connection } from "./executor.ts";
import type { SettingsRecord } from "./repo.ts";
import {
  appRootOf,
  connectionHostAccepted,
  connectionUserAccepted,
  portAccepted,
} from "./rules.ts";
import {
  type Invalid,
  type ServerFacts,
  type ServerSettings,
  type ServersContext,
  type SetSettingsResult,
} from "./shared.ts";

/**
 * 连接设置的读和整体替换（规格 RL-13、RL-17；设计 06a「用例」的 setSettings 一行）。
 * 这张表只有两条管理路由和执行器路径读：清单和详情的查询不碰它（设计 06a「表」），
 * 非管理员的回应里是结构上读不到档案，不靠映射函数记得剥。
 */

/** 一行设置里的连接档案；没配（或只配了应用根目录）回 null。三个连接列一起写、一起空。 */
export function connectionOfRow(row: SettingsRecord | undefined): Connection | null {
  if (
    row === undefined ||
    row.connUser === null ||
    row.connHost === null ||
    row.connPort === null
  ) {
    return null;
  }
  return { user: row.connUser, host: row.connHost, port: row.connPort };
}

/** 没有行就是「都没配」。 */
export function settingsOfRow(row: SettingsRecord | undefined): ServerSettings {
  return { connection: connectionOfRow(row), appRoot: row?.appRoot ?? "" };
}

/** 两份档案是不是同一份：三个值逐个相等。两边都没有（都清掉了）也算同一份。 */
export function sameConnection(left: Connection | null, right: Connection | null): boolean {
  if (left === null || right === null) return left === right;
  return left.user === right.user && left.host === right.host && left.port === right.port;
}

/** 用例这一层再判一遍档案的规则（路由那一层已经把过关；发布模块经 connectionOf 拿到的永远是收过的）。 */
function profileOf(connection: Connection | null): Connection | null | Invalid {
  if (connection === null) return null;
  const { user, host, port } = connection;
  if (!connectionUserAccepted(user) || !connectionHostAccepted(host) || !portAccepted(port)) {
    return { kind: "invalid", field: "connection" };
  }
  return { user, host, port };
}

/** 读一台的连接设置。服务器不在回 undefined；在但没有设置行回「都没配」。 */
export async function getSettings(
  ctx: ServersContext,
  id: string,
): Promise<ServerSettings | undefined> {
  const { db, repo } = ctx.deps;
  if ((await repo.findById(db, id)) === undefined) return undefined;
  return settingsOfRow(await repo.settingsOf(db, id));
}

/** 连接档案（规格 RL-13）。异步，只读库；没配、或服务器不存在回 undefined——这不是错。给发布模块用。 */
export async function connectionOf(
  ctx: ServersContext,
  id: string,
): Promise<Connection | undefined> {
  return connectionOfRow(await ctx.deps.repo.settingsOf(ctx.deps.db, id)) ?? undefined;
}

/**
 * 登记的两样事实（设计 06b 裁决第 9 题，2026-11-30 第二波只增）：服务器的名字和应用根目录。
 * 发布发起那一刻要把名字记进发布记录（Release.serverName，服务器以后删了历史还认得），远端路径要拼应用根目录。
 * 异步，只读库；服务器不存在回 undefined——这不是错。
 */
export async function factsOf(ctx: ServersContext, id: string): Promise<ServerFacts | undefined> {
  const { db, repo } = ctx.deps;
  const server = await repo.findById(db, id);
  if (server === undefined) return undefined;
  const settings = await repo.settingsOf(db, id);
  return { name: server.name, appRoot: settings?.appRoot ?? "" };
}

/**
 * 整体替换（规格 RL-17）：和原来一样回 ok、不写不发；变了就插或更新那一行、顺手挪这台的更新时间、
 * 发 updated 事件（changes 里只出现真变了的 connection、appRoot，各是「变了」），一个事务。
 * 档案变了（含清掉）就把验活复位成 unknown：换了一台主机之后旧的通断不再是这台的；复位不是探测的结果，不发事件。
 */
export async function setSettings(
  ctx: ServersContext,
  actorId: string,
  id: string,
  input: ServerSettings,
  traceId: string | undefined,
  resync: () => Promise<void>,
): Promise<SetSettingsResult> {
  const { db, repo, tuning } = ctx.deps;
  const connection = profileOf(input.connection);
  if (connection !== null && "kind" in connection) return connection;
  const appRoot = appRootOf(input.appRoot, tuning.limits);
  if (appRoot === undefined) return { kind: "invalid", field: "appRoot" };

  const outcome = await db.transaction(async (tx) => {
    if ((await repo.findById(tx, id)) === undefined) return { kind: "not_found" } as const;
    const before = settingsOfRow(await repo.settingsOf(tx, id));
    const connectionChanged = !sameConnection(before.connection, connection);
    const appRootChanged = before.appRoot !== appRoot;
    // 没变就不动：不写、不挪更新时间、不发事件（规格 RL-17）。
    if (!connectionChanged && !appRootChanged)
      return { kind: "ok", settings: before, changed: false } as const;

    const at = ctx.now();
    if (connection === null && appRoot === "") {
      // 都清掉了：没配就是没有行。
      await repo.clearSettings(tx, id);
    } else {
      await repo.saveSettings(tx, id, {
        connUser: connection?.user ?? null,
        connHost: connection?.host ?? null,
        connPort: connection?.port ?? null,
        appRoot,
      });
    }
    await repo.touch(tx, id, at);
    if (connectionChanged) await repo.resetReachability(tx, id);
    const changes: ServerUpdatedChanges = {};
    if (connectionChanged) changes.connection = { changed: true };
    if (appRootChanged) changes.appRoot = { changed: true };
    await ctx.emit(tx, SERVER_UPDATED, id, { serverId: id, actorId, changes }, traceId);
    return { kind: "ok", settings: { connection, appRoot }, changed: true } as const;
  });
  if (outcome.kind !== "ok") return outcome;
  // 写完叫验活重估（设计 06a「验活」的四个调用点之一）。
  if (outcome.changed) await resync();
  return { kind: "ok", settings: outcome.settings };
}
