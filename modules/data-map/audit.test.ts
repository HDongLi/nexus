import type { Db } from "@nexus/db";
import type { BindingShape } from "@nexus/deploy";
import { createFakeClockTimers } from "@nexus/timers";
import { describe, expect, it } from "vitest";
import { auditOf, parseAuditOutput, whollyUnreadable } from "./audit.ts";
import { authorityOf } from "./read.ts";
import type { DataMapRepo } from "./repo.ts";
import {
  anyDeployed,
  createRounds,
  deployedOnly,
  groupByServer,
  pooled,
  type Rounds,
} from "./rounds.ts";
import { AUDIT_SENTENCES } from "./sentences.ts";
import { createDataMapContext, DEFAULT_TUNING, type ResolvedDataMapDeps } from "./shared.ts";

/**
 * 审计输出的读法、一处落点的 audit 怎么拼、权威库怎么推、有界的池、两个定时轮约不约（规格 DM-40 到 DM-44、DM-20、DM-31 的纯函数那一半）。
 * 不碰数据库、不起进程。
 */

const MB = 1024 * 1024;
const CAP = 400 * MB;

describe("parseAuditOutput", () => {
  it("三种行各认各的：nocurrent 两格、unreadable 三格、finding 四格；超过封顶的按封顶记（规格 DM-41）", () => {
    const lines = parseAuditOutput(
      `0\tfinding\tmodels\t${String(300 * MB)}\n0\tfinding\ttmp\t${String(20 * MB)}\n1\tnocurrent\n2\tunreadable\tsecret\n3\tfinding\thuge\t${String(5 * 1024 * MB)}\n`,
      CAP,
      () => undefined,
    );
    expect(lines).toEqual([
      { group: 0, kind: "finding", name: "models", sizeBytes: 300 * MB },
      { group: 0, kind: "finding", name: "tmp", sizeBytes: 20 * MB },
      { group: 1, kind: "nocurrent", name: "", sizeBytes: 0 },
      { group: 2, kind: "unreadable", name: "secret", sizeBytes: 0 },
      { group: 3, kind: "finding", name: "huge", sizeBytes: CAP },
    ]);
  });

  it("读不懂的行丢弃并交给 onDropped：格数不对、字节不是数、组号不是数；空行跳过、末尾的 \\r 去掉", () => {
    const dropped: string[] = [];
    const lines = parseAuditOutput(
      "0\tfinding\tx\n0\tfinding\ty\tabc\nx\tfinding\tz\t1\n\n0\tfinding\tok\t8\r\n",
      CAP,
      (line) => dropped.push(line),
    );
    expect(lines).toEqual([{ group: 0, kind: "finding", name: "ok", sizeBytes: 8 }]);
    expect(dropped).toEqual(["0\tfinding\tx", "0\tfinding\ty\tabc", "x\tfinding\tz\t1"]);
  });
});

describe("auditOf（规格 DM-44 勘误）", () => {
  const previous = {
    checkedAt: "2026-12-01T00:00:00.000Z",
    findings: [{ name: "old", sizeBytes: 1 }],
    reason: "",
  };

  it("命令成了：findings 是这一轮的、体积大的在前、checkedAt 是现在；有 unreadable 行时 reason 说有的目录量不到", () => {
    const lines = parseAuditOutput(
      "0\tfinding\tsmall\t10\n0\tfinding\tbig\t900\n0\tunreadable\tlocked\n",
      CAP,
      () => undefined,
    );
    expect(auditOf(lines, 0, previous, "2026-12-04T00:00:00.000Z")).toEqual({
      checkedAt: "2026-12-04T00:00:00.000Z",
      findings: [
        { name: "big", sizeBytes: 900 },
        { name: "small", sizeBytes: 10 },
      ],
      reason: AUDIT_SENTENCES.partiallyUnreadable,
    });
    expect(AUDIT_SENTENCES.partiallyUnreadable).toContain("权限");
  });

  it("没有发现：findings 空、reason 空、checkedAt 更新", () => {
    expect(auditOf([], 0, previous, "2026-12-04T00:00:00.000Z")).toEqual({
      checkedAt: "2026-12-04T00:00:00.000Z",
      findings: [],
      reason: "",
    });
  });

  it("nocurrent：完整性检查没有做——checkedAt 和 findings 留着上一轮的，只换 reason", () => {
    expect(
      auditOf(
        parseAuditOutput("0\tnocurrent\n", CAP, () => undefined),
        0,
        previous,
        "2026-12-04T00:00:00.000Z",
      ),
    ).toEqual({
      ...previous,
      reason: AUDIT_SENTENCES.noCurrent,
    });
  });

  it("只看自己那一组的行", () => {
    const lines = parseAuditOutput(
      "0\tfinding\tother\t50\n1\tfinding\tmine\t60\n",
      CAP,
      () => undefined,
    );
    expect(auditOf(lines, 1, { checkedAt: "", findings: [], reason: "" }, "now").findings).toEqual([
      { name: "mine", sizeBytes: 60 },
    ]);
  });

  it("有行读不懂、其余读出了（2026-12-04 审查 D-02）：findings 和 checkedAt 照这一轮的给，reason 里说有的结果读不懂；和量不到的那句并排", () => {
    const lines = parseAuditOutput(
      "0\tfinding\tbig\t900\n0\tunreadable\tlocked\n",
      CAP,
      () => undefined,
    );
    expect(auditOf(lines, 0, previous, "2026-12-04T00:00:00.000Z", 2)).toEqual({
      checkedAt: "2026-12-04T00:00:00.000Z",
      findings: [{ name: "big", sizeBytes: 900 }],
      reason: "有的目录量不到（权限不够，或名字带控制字符）；有的结果读不懂",
    });
    // 只有被丢的行、这一组一行都没读出：也是「没有发现」加那一句，不是干净的「没有发现」。
    expect(auditOf([], 0, previous, "2026-12-04T00:00:00.000Z", 1)).toEqual({
      checkedAt: "2026-12-04T00:00:00.000Z",
      findings: [],
      reason: "有的结果读不懂",
    });
  });

  it("整段读不懂（审查 D-02）：输出不是空的却一行都没读出才算；空输出、只有空行的输出是真的没有发现", () => {
    expect(whollyUnreadable("Welcome to this server\n", [])).toBe(true);
    expect(whollyUnreadable(" \n\n", [])).toBe(false);
    expect(whollyUnreadable("", [])).toBe(false);
    expect(
      whollyUnreadable(
        "0\tfinding\tmodels\t1\n",
        parseAuditOutput("0\tfinding\tmodels\t1\n", CAP, () => undefined),
      ),
    ).toBe(false);
  });
});

const binding = (
  id: string,
  projectId: string,
  serverId: string,
  enabled = true,
): BindingShape => ({
  id,
  projectId,
  serverId,
  enabled,
  autoRelease: false,
  deployedCommit: "a".repeat(40),
  deployedAt: "2026-12-04T00:00:00.000Z",
  ahead: false,
  health: "healthy",
  healthCheckedAt: "",
  lastHealthyAt: "",
  runningVersion: "",
  deployedVersion: "",
  lastReleaseId: "",
  createdAt: "2026-12-04T00:00:00.000Z",
  updatedAt: "2026-12-04T00:00:00.000Z",
});

describe("authorityOf（规格 DM-05、DM-20）", () => {
  const A = binding("aaaa", "p1", "s1");
  const B = binding("bbbb", "p1", "s2");

  it("没有发成过的启用绑定 → none、两个键空串、没有一处是权威库", () => {
    expect(authorityOf(undefined, [A, B], () => "x")).toEqual({
      authority: { state: "none", serverId: "", serverName: "" },
      authorityBindingId: "",
    });
  });

  it("推出来的那台调用者看得见 → single 带编号和名字，那一处 isAuthority；看不见 → single 但两个键空串，isAuthority 仍只给那一处", () => {
    expect(
      authorityOf({ bindingId: "bbbb", serverId: "s2", port: 80 }, [A, B], (id) => `name-${id}`),
    ).toEqual({
      authority: { state: "single", serverId: "s2", serverName: "name-s2" },
      authorityBindingId: "bbbb",
    });
    expect(
      authorityOf({ bindingId: "bbbb", serverId: "s2", port: 80 }, [A], () => "name-s2"),
    ).toEqual({
      authority: { state: "single", serverId: "", serverName: "" },
      authorityBindingId: "bbbb",
    });
  });
});

describe("一轮怎么分组、怎么并发", () => {
  it("deployedOnly 只留发成过的；groupByServer 按服务器归组", () => {
    const notYet = { ...binding("cccc", "p1", "s1"), deployedCommit: "" };
    expect(deployedOnly([binding("a", "p", "s"), notYet]).map((b) => b.id)).toEqual(["a"]);
    const grouped = groupByServer([
      binding("a", "p1", "s1"),
      binding("b", "p2", "s2"),
      binding("c", "p3", "s1"),
    ]);
    expect([...grouped.keys()]).toEqual(["s1", "s2"]);
    expect(grouped.get("s1")?.map((b) => b.id)).toEqual(["a", "c"]);
  });

  it("pooled：至多 limit 台同时跑；一台抛错只影响这一台，别的照常跑完", async () => {
    let running = 0;
    let peak = 0;
    const done: string[] = [];
    const failed: string[] = [];
    await pooled(
      ["a", "b", "c", "d", "e"],
      2,
      async (id) => {
        running += 1;
        peak = Math.max(peak, running);
        await new Promise((resolve) => setTimeout(resolve, 5));
        running -= 1;
        if (id === "c") throw new Error("boom");
        done.push(id);
      },
      (id) => failed.push(id),
    );
    expect(peak).toBe(2);
    expect(done.sort()).toEqual(["a", "b", "d", "e"]);
    expect(failed).toEqual(["c"]);
  });
});

describe("两个定时轮约不约（规格 DM-31；2026-12-04 审查 D-04）", () => {
  /** 装一对定时轮：绑定清单是调用方的那一份（每次问都拿它此刻的样子）；仓储的桩只有自己两张表的那几问。 */
  function staged(bindings: BindingShape[], asked: string[]): Rounds {
    const repo: DataMapRepo = {
      locationsOf: async () => [],
      roundStartedAt: async () => null,
      markRoundStarted: async () => undefined,
      recordMeasured: async () => undefined,
      recordAudited: async () => undefined,
    };
    const deps: ResolvedDataMapDeps = {
      db: {} as Db,
      repo,
      timers: createFakeClockTimers().timers,
      visibleProjects: async () => [],
      visibleBindings: async () => [],
      allBindings: async () => {
        asked.push("allBindings");
        return [...bindings];
      },
      deployedTargetOf: async () => undefined,
      servers: { connectionOf: async () => undefined, factsOf: async () => undefined },
      executor: {
        configured: true,
        run: () => Promise.reject(new Error("约不约不碰执行器")),
        upload: () => Promise.reject(new Error("约不约不传文件")),
        download: () => Promise.reject(new Error("约不约不取文件")),
      },
      git: { run: () => Promise.reject(new Error("约不约不跑 git")) },
      repoPathOf: (projectId) => projectId,
      log: { warn: () => undefined, error: () => undefined },
      now: () => new Date("2026-12-04T00:00:00.000Z"),
      tuning: DEFAULT_TUNING,
    };
    return createRounds(createDataMapContext(deps));
  }

  it("anyDeployed：只有没发成过的绑定是假、空的是假；有一条发成过就是真——停用的也算", () => {
    const notYet = { ...binding("cccc", "p1", "s1"), deployedCommit: "" };
    expect(anyDeployed([])).toBe(false);
    expect(anyDeployed([notYet])).toBe(false);
    expect(anyDeployed([notYet, { ...binding("dddd", "p1", "s1"), enabled: false }])).toBe(true);
  });

  it("约不约只问发布模块的全量绑定清单 deps.allBindings，不问仓储：没有发成过的绑定两个轮都不约，有就各约一只，没了再收掉", async () => {
    const notYet = { ...binding("cccc", "p1", "s1"), deployedCommit: "" };
    const asked: string[] = [];
    const none = staged([notYet], asked);
    await none.measure.sync();
    await none.audit.sync();
    expect(asked).toEqual(["allBindings", "allBindings"]);
    expect(none.measure.state()).toEqual({ scheduled: false, running: false });
    expect(none.audit.state()).toEqual({ scheduled: false, running: false });
    await none.shutdown();

    // 清单是活的：重估时再问一次，拿的是此刻的绑定。
    const list = [notYet, binding("dddd", "p1", "s2")];
    const some = staged(list, []);
    await some.measure.sync();
    await some.audit.sync();
    expect(some.measure.state()).toEqual({ scheduled: true, running: false });
    expect(some.audit.state()).toEqual({ scheduled: true, running: false });
    list.pop();
    await some.measure.sync();
    await some.audit.sync();
    expect(some.measure.state()).toEqual({ scheduled: false, running: false });
    expect(some.audit.state()).toEqual({ scheduled: false, running: false });
    await some.shutdown();
  });
});
