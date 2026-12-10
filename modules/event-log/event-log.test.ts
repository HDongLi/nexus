import { createDatabase, type DatabaseHandle } from "@nexus/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createEventLog,
  InvalidEventError,
  type EmitInput,
  type EventLog,
  type EventRecord,
} from "./index.ts";

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => {
    queueMicrotask(resolve);
  });
}

function started(payload: unknown = {}): EmitInput {
  return { type: "system.started", source: "system", payload };
}

describe("事件日志（真实内存 PGlite，仅经公开出口 index.ts）", () => {
  let handle: DatabaseHandle;
  let log: EventLog;

  beforeAll(async () => {
    handle = await createDatabase({});
    await handle.db.execute(`
      CREATE TABLE "events" (
        "id" bigserial PRIMARY KEY NOT NULL,
        "type" text NOT NULL,
        "source" text NOT NULL,
        "subject" text,
        "payload" jsonb NOT NULL,
        "occurred_at" timestamp with time zone NOT NULL,
        "trace_id" text
      )
    `);
    await handle.db.execute(
      `CREATE INDEX "events_type_id_idx" ON "events" USING btree ("type", "id")`,
    );
    await handle.db.execute(
      `CREATE INDEX "events_subject_id_idx" ON "events" USING btree ("subject", "id")`,
    );
  });

  beforeEach(async () => {
    await handle.db.execute(`TRUNCATE TABLE "events" RESTART IDENTITY`);
    log = createEventLog({ db: handle.db });
  });

  afterAll(async () => {
    await handle.close();
  });

  describe("存量 emit 与 list 向后兼容", () => {
    it("拒绝不合信封的事件，不落库也不唤醒订阅者", async () => {
      let woken = 0;
      log.subscribe(() => {
        woken += 1;
      });

      await expect(
        log.emit({ type: "Bad Name", source: "system", payload: {} }),
      ).rejects.toBeInstanceOf(InvalidEventError);
      await expect(log.emit({ type: "started", source: "system", payload: {} })).rejects.toThrow(
        InvalidEventError,
      );
      await expect(
        log.emit({ type: "system.started", source: "System", payload: {} }),
      ).rejects.toThrow(InvalidEventError);

      await flushMicrotasks();
      expect(woken).toBe(0);
      expect(await log.list({})).toEqual([]);
    });

    it("发出时自动补发生时间，未传的可选字段不暴露 null，给了原样保留", async () => {
      const before = Date.now();
      const minimal = await log.emit(started({ bootId: "b-1" }));
      expect(minimal.id).toBe(1);
      expect(minimal.type).toBe("system.started");
      expect(minimal.source).toBe("system");
      expect(minimal.payload).toEqual({ bootId: "b-1" });
      expect("subject" in minimal).toBe(false);
      expect("traceId" in minimal).toBe(false);
      expect(Math.abs(new Date(minimal.occurredAt).getTime() - before)).toBeLessThan(2000);

      const full = await log.emit({
        type: "projects.project.created",
        source: "projects",
        subject: "demo",
        payload: { slug: "demo" },
        occurredAt: "2026-12-10T00:00:00.000Z",
        traceId: "tr-1",
      });
      expect(full).toEqual({
        id: 2,
        type: "projects.project.created",
        source: "projects",
        subject: "demo",
        payload: { slug: "demo" },
        occurredAt: "2026-12-10T00:00:00.000Z",
        traceId: "tr-1",
      });
    });

    it("list 保持新的在前（降序），支持过滤条件与 1..200（缺省 50）条数钳制", async () => {
      await log.emit(started({ seq: 1 }));
      await log.emit({
        type: "projects.project.created",
        source: "projects",
        subject: "p-a",
        payload: { seq: 2 },
      });
      await log.emit({
        type: "projects.project.created",
        source: "projects",
        subject: "p-b",
        payload: { seq: 3 },
      });

      const newestFirst = await log.list({});
      expect(newestFirst.map((e) => e.id)).toEqual([3, 2, 1]);

      const filtered = await log.list({
        type: "projects.project.created",
        subject: "p-b",
        after: 1,
      });
      expect(filtered.map((e) => e.id)).toEqual([3]);

      const clampedLow = await log.list({ limit: 0 });
      expect(clampedLow.map((e) => e.id)).toEqual([3]);

      for (let i = 4; i <= 205; i++) {
        await log.emit(started({ seq: i }));
      }
      const defaultFifty = await log.list({});
      expect(defaultFifty).toHaveLength(50);
      expect(defaultFifty[0]?.id).toBe(205);
      expect(defaultFifty[49]?.id).toBe(156);

      const clampedHigh = await log.list({ limit: 999 });
      expect(clampedHigh).toHaveLength(200);
      expect(clampedHigh[0]?.id).toBe(205);
      expect(clampedHigh[199]?.id).toBe(6);
    });
  });

  describe("升序游标读取 listAfter", () => {
    it("空库与游标已追平末尾时均返回空数组", async () => {
      expect(await log.listAfter({ afterId: 0 })).toEqual([]);

      const written = await log.emit(started());
      expect(await log.listAfter({ afterId: written.id })).toEqual([]);
      expect(await log.listAfter({ afterId: written.id + 100 })).toEqual([]);
    });

    it("afterId = 0 全量严格按 id 升序返回，记录形状与 emit 一致", async () => {
      const e1 = await log.emit(started({ step: 1 }));
      const e2 = await log.emit({
        type: "projects.project.created",
        source: "projects",
        subject: "alpha",
        payload: { step: 2 },
        traceId: "t-alpha",
      });
      const e3 = await log.emit({
        type: "queue.task.enqueued",
        source: "queue",
        subject: "alpha",
        payload: { step: 3 },
      });

      const all = await log.listAfter({ afterId: 0 });
      expect(all).toEqual([e1, e2, e3]);
      expect(all.map((e) => e.id)).toEqual([1, 2, 3]);
    });

    it("分页游标接续（含回滚事务造成的 bigserial 跳号）零重复、零遗漏", async () => {
      const expectedIds: number[] = [];
      for (let i = 1; i <= 5; i++) {
        expectedIds.push((await log.emit(started({ n: i }))).id);
      }

      // 中途发生一次回滚事务，消耗一个序列号但未提交落盘
      await expect(
        handle.db.transaction(async (tx) => {
          await log.emit(started({ rolledBack: 1 }), tx);
          throw new Error("模拟业务写库失败回滚");
        }),
      ).rejects.toThrow("模拟业务写库失败回滚");

      for (let i = 6; i <= 10; i++) {
        expectedIds.push((await log.emit(started({ n: i }))).id);
      }
      expect(expectedIds[5]).toBeGreaterThan((expectedIds[4] ?? 0) + 1);

      const consumed: EventRecord[] = [];
      let cursor = 0;
      for (;;) {
        const batch = await log.listAfter({ afterId: cursor, limit: 3 });
        if (batch.length === 0) break;
        consumed.push(...batch);
        cursor = batch[batch.length - 1]!.id;
      }

      expect(consumed.map((e) => e.id)).toEqual(expectedIds);
      expect(consumed.map((e) => (e.payload as { n: number }).n)).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
      ]);
    });

    it("limit 缺省 100、钳制 1..500，且拒绝非法 afterId 与 NaN", async () => {
      await expect(log.listAfter({ afterId: -1 })).rejects.toBeInstanceOf(RangeError);
      await expect(log.listAfter({ afterId: 1.5 })).rejects.toBeInstanceOf(RangeError);
      await expect(log.listAfter({ afterId: Number.NaN })).rejects.toBeInstanceOf(RangeError);
      await expect(log.listAfter({ afterId: 0, limit: Number.NaN })).rejects.toBeInstanceOf(
        RangeError,
      );

      for (let i = 1; i <= 505; i++) {
        await log.emit(started({ i }));
      }

      expect((await log.listAfter({ afterId: 0, limit: 0 })).map((e) => e.id)).toEqual([1]);
      expect((await log.listAfter({ afterId: 0, limit: -20 })).map((e) => e.id)).toEqual([1]);

      const defaultBatch = await log.listAfter({ afterId: 0 });
      expect(defaultBatch).toHaveLength(100);
      expect(defaultBatch[0]?.id).toBe(1);
      expect(defaultBatch[99]?.id).toBe(100);

      const maxBatch = await log.listAfter({ afterId: 0, limit: 2000 });
      expect(maxBatch).toHaveLength(500);
      expect(maxBatch[0]?.id).toBe(1);
      expect(maxBatch[499]?.id).toBe(500);

      const tailBatch = await log.listAfter({ afterId: 500, limit: 500 });
      expect(tailBatch.map((e) => e.id)).toEqual([501, 502, 503, 504, 505]);
    });
  });

  describe("非阻塞唤醒钩子 subscribe 与事务安全 notify", () => {
    it("独立 emit（无 tx）落库后非阻塞唤醒，notify 在当前同步栈不阻塞", async () => {
      const seenIds: number[] = [];
      let doneResolve: (() => void) | undefined;
      const consumedPromise = new Promise<void>((resolve) => {
        doneResolve = resolve;
      });

      log.subscribe(() => {
        void log.listAfter({ afterId: 0 }).then((rows) => {
          seenIds.push(...rows.map((r) => r.id));
          doneResolve?.();
        });
      });

      const rec = await log.emit(started({ ok: true }));
      await consumedPromise;
      expect(seenIds).toEqual([rec.id]);

      let syncCheck = 0;
      log.subscribe(() => {
        syncCheck += 1;
      });
      log.notify();
      expect(syncCheck).toBe(0);
      await flushMicrotasks();
      expect(syncCheck).toBe(1);
    });

    it("unsubscribe 解绑后不再触发，重复解绑幂等，微任务执行前解绑亦不误触发", async () => {
      let countA = 0;
      let countB = 0;
      const unsubA = log.subscribe(() => {
        countA += 1;
      });
      log.subscribe(() => {
        countB += 1;
      });

      await log.emit(started());
      await flushMicrotasks();
      expect(countA).toBe(1);
      expect(countB).toBe(1);

      unsubA();
      unsubA();

      await log.emit(started());
      await flushMicrotasks();
      expect(countA).toBe(1);
      expect(countB).toBe(2);

      let transient = 0;
      const unsubTransient = log.subscribe(() => {
        transient += 1;
      });
      log.notify();
      unsubTransient();
      await flushMicrotasks();
      expect(transient).toBe(0);
    });

    it("单个 listener 同步抛错或返回拒绝 Promise 不影响主业务与其他监听者", async () => {
      const order: string[] = [];
      log.subscribe(() => {
        order.push("first");
      });
      log.subscribe(() => {
        order.push("throwing");
        throw new Error("坏消费者同步异常");
      });
      log.subscribe((() => Promise.reject(new Error("坏消费者异步拒绝"))) as () => void);
      log.subscribe(() => {
        order.push("last");
      });

      const record = await log.emit(started({ safe: true }));
      await flushMicrotasks();

      expect(record.id).toBe(1);
      expect(order).toEqual(["first", "throwing", "last"]);
    });

    it("带 tx 的 emit 在事务内不抢跑唤醒：回滚零误唤醒，提交后调 notify 正常唤醒并可见", async () => {
      let wakeCount = 0;
      const snapshots: number[][] = [];
      log.subscribe(() => {
        wakeCount += 1;
      });

      await expect(
        handle.db.transaction(async (tx) => {
          await log.emit(started({ step: "abort" }), tx);
          await flushMicrotasks();
          expect(wakeCount).toBe(0);
          throw new Error("事务取消");
        }),
      ).rejects.toThrow("事务取消");

      await flushMicrotasks();
      expect(wakeCount).toBe(0);
      expect(await log.listAfter({ afterId: 0 })).toEqual([]);

      let readDone: (() => void) | undefined;
      const readPromise = new Promise<void>((resolve) => {
        readDone = resolve;
      });
      log.subscribe(() => {
        void log.listAfter({ afterId: 0 }).then((rows) => {
          snapshots.push(rows.map((r) => r.id));
          readDone?.();
        });
      });

      await handle.db.transaction(async (tx) => {
        await log.emit(started({ n: 1 }), tx);
        await log.emit(started({ n: 2 }), tx);
        await flushMicrotasks();
        expect(wakeCount).toBe(0);
      });

      expect(wakeCount).toBe(0);
      log.notify();
      await readPromise;

      expect(wakeCount).toBe(1);
      expect(snapshots).toEqual([[2, 3]]);
    });
  });
});
