import type { Executor, Tx } from "@nexus/db";
import type { EventRecord } from "@nexus/event-log";
import { and, eq, isNull, like, lte, notInArray, or, type SQL } from "drizzle-orm";
import type { OntologyProjectionPlan, UpsertEdgeCommand } from "./projector-rules.ts";
import {
  createOntologyQueriesRepo,
  type OntologyQueriesRepo,
  type OntologyVisibilityScope,
} from "./repo-queries.ts";
import {
  ontologyCursors,
  ontologyEdges,
  ontologyObjectSnapshots,
  ontologyObjects,
  type OntologyEdgeRow,
  type OntologyObjectRow,
} from "./schema.ts";
import { canonicalJson } from "./schemas.ts";

/**
 * 客观语义本体投影写入与幂等快照持久化仓储（2026-12-12 T-0134，设计 §2.2.1 & §2.2.2）。
 * 配合 repo-queries.ts 承载本模块全部 SQL 访问，严格遵守 sql-only-in-repo-and-schema 铁律。
 */

export type { OntologyVisibilityScope };

export interface OntologyRepo extends OntologyQueriesRepo {
  getCursor(executor: Executor, consumer: string): Promise<number>;
  upsertCursor(executor: Executor, consumer: string, lastEventId: number, now: Date): Promise<void>;
  applyProjectionPlan(
    tx: Tx,
    event: Pick<EventRecord, "id" | "type" | "occurredAt">,
    plan: OntologyProjectionPlan,
    fallbackNow: Date,
  ): Promise<void>;
}

function parseOccurredAt(iso: string, fallbackNow: Date): Date {
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? fallbackNow : parsed;
}

async function findObjectByUri(tx: Tx, uri: string): Promise<OntologyObjectRow | undefined> {
  const [row] = await tx
    .select()
    .from(ontologyObjects)
    .where(eq(ontologyObjects.uri, uri))
    .limit(1);
  return row;
}

async function findEdge(
  tx: Tx,
  fromUri: string,
  relation: OntologyEdgeRow["relation"],
  toUri: string,
): Promise<OntologyEdgeRow | undefined> {
  const [row] = await tx
    .select()
    .from(ontologyEdges)
    .where(
      and(
        eq(ontologyEdges.fromUri, fromUri),
        eq(ontologyEdges.relation, relation),
        eq(ontologyEdges.toUri, toUri),
      ),
    )
    .limit(1);
  return row;
}

async function upsertEdgeInTx(
  tx: Tx,
  eventId: number,
  occurredAt: Date,
  cmd: UpsertEdgeCommand,
): Promise<void> {
  const existing = await findEdge(tx, cmd.fromUri, cmd.relation, cmd.toUri);
  if (existing === undefined) {
    await tx.insert(ontologyEdges).values({
      fromUri: cmd.fromUri,
      relation: cmd.relation,
      toUri: cmd.toUri,
      lifecycleState: cmd.lifecycleState,
      projectId: cmd.projectId ?? null,
      attributes: cmd.attributesPatch ?? {},
      firstEventId: eventId,
      lastEventId: eventId,
      createdAt: occurredAt,
      updatedAt: occurredAt,
    });
    return;
  }

  // 游标重放幂等守卫：已合并过更新事件的边不向旧事件回退。
  if (eventId < existing.lastEventId) return;

  const nextProjectId = cmd.projectId === undefined ? existing.projectId : cmd.projectId;
  const nextAttributes = { ...existing.attributes, ...cmd.attributesPatch };
  const changed =
    existing.lifecycleState !== cmd.lifecycleState ||
    existing.projectId !== nextProjectId ||
    canonicalJson(existing.attributes) !== canonicalJson(nextAttributes);

  if (!changed && eventId === existing.lastEventId) return;

  await tx
    .update(ontologyEdges)
    .set({
      lifecycleState: cmd.lifecycleState,
      projectId: nextProjectId,
      attributes: nextAttributes,
      lastEventId: eventId,
      ...(changed ? { updatedAt: occurredAt } : {}),
    })
    .where(
      and(
        eq(ontologyEdges.fromUri, cmd.fromUri),
        eq(ontologyEdges.relation, cmd.relation),
        eq(ontologyEdges.toUri, cmd.toUri),
      ),
    );
}

export function createOntologyRepo(): OntologyRepo {
  const queries = createOntologyQueriesRepo();

  return {
    ...queries,

    async getCursor(executor, consumer) {
      const [row] = await executor
        .select({ lastEventId: ontologyCursors.lastEventId })
        .from(ontologyCursors)
        .where(eq(ontologyCursors.consumer, consumer))
        .limit(1);
      return row?.lastEventId ?? 0;
    },

    async upsertCursor(executor, consumer, lastEventId, now) {
      await executor
        .insert(ontologyCursors)
        .values({ consumer, lastEventId, updatedAt: now })
        .onConflictDoUpdate({
          target: ontologyCursors.consumer,
          set: { lastEventId, updatedAt: now },
        });
    },

    async applyProjectionPlan(tx, event, plan, fallbackNow) {
      if (plan.skipped) return;
      const occurredAt = parseOccurredAt(event.occurredAt, fallbackNow);

      // 1. 确保关联端点延续体占位存在（绝不覆盖既有对象的真实标题或生命周期）。
      for (const ph of plan.placeholders) {
        const existing = await findObjectByUri(tx, ph.uri);
        if (existing !== undefined) continue;
        await tx.insert(ontologyObjects).values({
          uri: ph.uri,
          objectType: ph.objectType,
          objectId: ph.objectId,
          projectId: ph.projectId,
          title: ph.defaultTitle,
          subtitle: ph.defaultSubtitle,
          lifecycleState: "active",
          attributes: ph.defaultAttributes,
          firstEventId: event.id,
          lastEventId: event.id,
          createdAt: occurredAt,
          updatedAt: occurredAt,
        });
        await tx
          .insert(ontologyObjectSnapshots)
          .values({
            uri: ph.uri,
            eventId: event.id,
            eventType: event.type,
            lifecycleState: "active",
            title: ph.defaultTitle,
            attributes: ph.defaultAttributes,
            summary: ph.snapshotSummary,
            occurredAt,
          })
          .onConflictDoNothing({
            target: [ontologyObjectSnapshots.uri, ontologyObjectSnapshots.eventId],
          });
      }

      // 2. 物化延续体对象并仅在首次创建或关键事实（lifecycle/title/attributes）变迁时写幂等快照。
      for (const cmd of plan.objects) {
        const existing = await findObjectByUri(tx, cmd.uri);
        if (existing === undefined) {
          const title = cmd.title ?? cmd.fallbackTitle;
          const subtitle = cmd.subtitle ?? cmd.fallbackSubtitle ?? "";
          const attributes = { ...cmd.defaultAttributes, ...cmd.attributesPatch };
          await tx.insert(ontologyObjects).values({
            uri: cmd.uri,
            objectType: cmd.objectType,
            objectId: cmd.objectId,
            projectId: cmd.projectId ?? null,
            title,
            subtitle,
            lifecycleState: cmd.lifecycleState,
            attributes,
            firstEventId: event.id,
            lastEventId: event.id,
            createdAt: occurredAt,
            updatedAt: occurredAt,
          });
          await tx
            .insert(ontologyObjectSnapshots)
            .values({
              uri: cmd.uri,
              eventId: event.id,
              eventType: event.type,
              lifecycleState: cmd.lifecycleState,
              title,
              attributes,
              summary: cmd.snapshotSummary,
              occurredAt,
            })
            .onConflictDoNothing({
              target: [ontologyObjectSnapshots.uri, ontologyObjectSnapshots.eventId],
            });
          continue;
        }

        if (event.id < existing.lastEventId) continue;

        const nextTitle = cmd.title ?? existing.title;
        const nextSubtitle = cmd.subtitle ?? existing.subtitle;
        const nextProjectId = cmd.projectId === undefined ? existing.projectId : cmd.projectId;
        const nextAttributes = {
          ...cmd.defaultAttributes,
          ...existing.attributes,
          ...cmd.attributesPatch,
        };
        const snapshotDiffers =
          existing.lifecycleState !== cmd.lifecycleState ||
          existing.title !== nextTitle ||
          canonicalJson(existing.attributes) !== canonicalJson(nextAttributes);
        const metaDiffers =
          existing.subtitle !== nextSubtitle || existing.projectId !== nextProjectId;

        if (snapshotDiffers || metaDiffers || event.id > existing.lastEventId) {
          await tx
            .update(ontologyObjects)
            .set({
              title: nextTitle,
              subtitle: nextSubtitle,
              projectId: nextProjectId,
              lifecycleState: cmd.lifecycleState,
              attributes: nextAttributes,
              lastEventId: event.id,
              ...(snapshotDiffers || metaDiffers ? { updatedAt: occurredAt } : {}),
            })
            .where(eq(ontologyObjects.uri, cmd.uri));
        }

        if (snapshotDiffers) {
          await tx
            .insert(ontologyObjectSnapshots)
            .values({
              uri: cmd.uri,
              eventId: event.id,
              eventType: event.type,
              lifecycleState: cmd.lifecycleState,
              title: nextTitle,
              attributes: nextAttributes,
              summary: cmd.snapshotSummary,
              occurredAt,
            })
            .onConflictDoNothing({
              target: [ontologyObjectSnapshots.uri, ontologyObjectSnapshots.eventId],
            });
        }
      }

      // 3. 平滑退役已删除/解绑端点的活跃关系边（带 last_event_id <= event.id 重放保护）。
      for (const ret of plan.retireEdges) {
        const clauses: (SQL | undefined)[] = [
          eq(ontologyEdges.lifecycleState, "active"),
          lte(ontologyEdges.lastEventId, event.id),
        ];
        if (ret.relation !== undefined) {
          clauses.push(eq(ontologyEdges.relation, ret.relation));
        }
        if (ret.direction === "outgoing") {
          clauses.push(eq(ontologyEdges.fromUri, ret.uri));
          if (ret.exceptPeerUris !== undefined && ret.exceptPeerUris.length > 0) {
            clauses.push(notInArray(ontologyEdges.toUri, [...ret.exceptPeerUris]));
          }
        } else if (ret.direction === "incoming") {
          clauses.push(eq(ontologyEdges.toUri, ret.uri));
          if (ret.exceptPeerUris !== undefined && ret.exceptPeerUris.length > 0) {
            clauses.push(notInArray(ontologyEdges.fromUri, [...ret.exceptPeerUris]));
          }
        } else {
          clauses.push(
            or(
              eq(ontologyEdges.fromUri, ret.uri),
              eq(ontologyEdges.toUri, ret.uri),
              ...(ret.alsoByProjectId !== undefined
                ? [eq(ontologyEdges.projectId, ret.alsoByProjectId)]
                : []),
            ),
          );
        }
        await tx
          .update(ontologyEdges)
          .set({ lifecycleState: "retired", lastEventId: event.id, updatedAt: occurredAt })
          .where(and(...clauses));
      }

      // 4. 物化或更新 O2O 有向关系边。
      for (const edgeCmd of plan.edges) {
        await upsertEdgeInTx(tx, event.id, occurredAt, edgeCmd);
      }

      // 5. 对齐工程对全局 Skill 与全局 MCP 服务器的 exposes_tool 绑定集合（不影响工程级私有能力）。
      for (const sync of plan.syncGlobalBindings) {
        const existingGlobalEdges = await tx
          .select({ edge: ontologyEdges })
          .from(ontologyEdges)
          .innerJoin(ontologyObjects, eq(ontologyObjects.uri, ontologyEdges.toUri))
          .where(
            and(
              eq(ontologyEdges.fromUri, sync.projectUri),
              eq(ontologyEdges.relation, "exposes_tool"),
              isNull(ontologyObjects.projectId),
              or(
                like(ontologyEdges.toUri, "nx://skill/%"),
                like(ontologyEdges.toUri, "nx://mcp_server/%"),
              ),
            ),
          );

        const activeSet = new Set(sync.activeGlobalToolUris);
        for (const { edge } of existingGlobalEdges) {
          if (
            !activeSet.has(edge.toUri) &&
            edge.lifecycleState === "active" &&
            edge.lastEventId <= event.id
          ) {
            await tx
              .update(ontologyEdges)
              .set({ lifecycleState: "retired", lastEventId: event.id, updatedAt: occurredAt })
              .where(
                and(
                  eq(ontologyEdges.fromUri, edge.fromUri),
                  eq(ontologyEdges.relation, edge.relation),
                  eq(ontologyEdges.toUri, edge.toUri),
                ),
              );
          }
        }

        for (const targetUri of sync.activeGlobalToolUris) {
          await upsertEdgeInTx(tx, event.id, occurredAt, {
            fromUri: sync.projectUri,
            relation: "exposes_tool",
            toUri: targetUri,
            lifecycleState: "active",
            projectId: sync.projectId,
            attributesPatch: { scope: "global" },
          });
        }
      }
    },
  };
}
