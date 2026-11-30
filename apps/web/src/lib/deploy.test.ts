import type { ApiFailure } from "@nexus/api-client";
import { describe, expect, it } from "vitest";
import {
  bindingsKey,
  groupBindingsByServer,
  healthInfo,
  healthTitle,
  historyKey,
  historyQuery,
  lastReleaseLabel,
  migrationsSentence,
  oldestRunning,
  reasonSentence,
  releaseOutcome,
  shortReleaseCommit,
  STEP_LABELS,
  STEP_ORDER,
  STEP_STATUS_INFO,
  TRIGGER_LABELS,
  versionMismatch,
  type Binding,
  type Health,
  type PreflightReason,
  type Release,
} from "./deploy.ts";
import { explainFailure } from "./failure.ts";
import { formatLocalTime } from "./time.ts";

const binding = (patch: Partial<Binding> = {}): Binding => ({
  id: "b-1",
  projectId: "p-1",
  serverId: "s-1",
  enabled: true,
  autoRelease: false,
  deployedCommit: "",
  deployedAt: "",
  ahead: true,
  health: "not_deployed",
  healthCheckedAt: "",
  lastHealthyAt: "",
  runningVersion: "",
  deployedVersion: "",
  lastReleaseId: "",
  createdAt: "2026-11-30T00:00:00.000Z",
  updatedAt: "2026-11-30T00:00:00.000Z",
  ...patch,
});

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const OTHER_COMMIT = "fedcba9876543210fedcba9876543210fedcba98";
const release = (patch: Partial<Release> = {}): Release => ({
  id: "r-1",
  projectId: "p-1",
  serverId: "s-1",
  serverName: "演示服务器",
  bindingId: "b-1",
  commit: COMMIT,
  trigger: "person",
  status: "succeeded",
  step: "cleanup",
  reason: "",
  switchedBack: false,
  createdById: "u-1",
  startedAt: "2026-11-30T01:00:00.000Z",
  finishedAt: "2026-11-30T01:00:20.000Z",
  ...patch,
});

const SEVEN: readonly Health[] = [
  "healthy",
  "unhealthy",
  "stopped",
  "unreachable",
  "unknown",
  "not_deployed",
  "disabled",
];

describe("健康圆点的七种样子（规格 RL-29、RL-30，设计 06b「页面」）", () => {
  it("七种各一个样子：颜色、形状或图标、词都照设计那张单子", () => {
    expect(SEVEN.map((health) => healthInfo(health))).toEqual([
      { tone: "ok", shape: "dot", icon: null, label: "健康" },
      { tone: "fail", shape: "dot", icon: null, label: "不健康" },
      { tone: "neutral", shape: "icon", icon: "square", label: "已停止" },
      { tone: "fail", shape: "icon", icon: "unplug", label: "连不上这台服务器" },
      { tone: "warn", shape: "icon", icon: "help", label: "探测出错" },
      { tone: "neutral", shape: "ring", icon: null, label: "未发布" },
      { tone: "neutral", shape: "icon", icon: "ban", label: "已停用" },
    ]);
  });

  it("不靠颜色单独表意（ADR 0004）：同一种颜色的两种，形状或图标一定不同；七句词各不相同", () => {
    const infos = SEVEN.map((health) => healthInfo(health));
    for (const [index, one] of infos.entries()) {
      for (const [otherIndex, other] of infos.entries()) {
        if (index === otherIndex) continue;
        if (one.tone === other.tone)
          expect(
            one.shape !== other.shape || one.icon !== other.icon,
            `${one.label} 和 ${other.label} 同色，要靠形状或图标分得清`,
          ).toBe(true);
        expect(one.label, "七句词各不相同").not.toBe(other.label);
      }
    }
  });

  it("每种都是三样齐：图标只配给「形状是图标」的那几种，其余没有图标", () => {
    for (const health of SEVEN) {
      const info = healthInfo(health);
      expect(info.label.length, health).toBeGreaterThan(0);
      expect(info.shape === "icon", health).toBe(info.icon !== null);
    }
  });

  it("悬停的说明带「上次正常」的时刻：只有不是 healthy 的那几种、而且健康过的才带（规格 RL-30）", () => {
    const at = "2026-11-30T01:02:03.000Z";
    for (const health of SEVEN) {
      const label = healthInfo(health).label;
      // 从没健康过：只有词。
      expect(healthTitle(health, ""), health).toBe(label);
      if (health === "healthy") expect(healthTitle(health, at), health).toBe(label);
      else
        expect(healthTitle(health, at), health).toBe(`${label} · 上次正常：${formatLocalTime(at)}`);
    }
  });
});

describe("运行的版本和发出去的不一致（规格 RL-31；2026-11-30 真机实弹后基准换成发成那一刻的自报版本）", () => {
  // 表里的 deployedCommit 都是发了 COMMIT 之后的状态：基准不再看它。
  const CASES: readonly [string, string, string, boolean][] = [
    ["自报的是提交号，和发成时记下的一样", COMMIT, COMMIT, false],
    ["自报的是版本号，和发成时记下的一样", "1.0.0", "1.0.0", false],
    ["现在自报的是另一个提交号", OTHER_COMMIT, COMMIT, true],
    ["现在自报的是另一个版本号", "9.9.9", "1.0.0", true],
    ["一边是版本号、一边是提交号：平台不换算，逐字对不上就是不一致", "1.0.0", COMMIT, true],
    ["现在没自报", "", "1.0.0", false],
    ["发成那一刻没自报：永远不比", "1.0.0", "", false],
    ["两边都没自报", "", "", false],
  ];

  it.each(CASES)("%s：%s 对 %s → %s", (_name, runningVersion, deployedVersion, expected) => {
    expect(
      versionMismatch(binding({ runningVersion, deployedVersion, deployedCommit: COMMIT })),
    ).toBe(expected);
  });

  it("自报版本号的工程发成后不再常亮那一句：拿发成的提交号当基准时会亮（2026-11-30 真机实弹的那一台），现在不亮", () => {
    const demo = binding({
      runningVersion: "1.0.0",
      deployedVersion: "1.0.0",
      deployedCommit: COMMIT,
    });
    expect(versionMismatch(demo)).toBe(false);
    // 旧的判定在同一个绑定上是「亮」：这就是实弹里那句「线上自报的是 1.0.0，发出去的是 c179a4c」的来历。
    expect(demo.runningVersion !== "" && demo.runningVersion !== demo.deployedCommit).toBe(true);
  });
});

describe("预检不能发的原因各一句人话（规格 RL-35、RL-67）", () => {
  const REASONS: readonly [PreflightReason, string][] = [
    ["binding_disabled", "停用"],
    ["release_in_flight", "还在跑"],
    ["unconfigured", "部署钥匙"],
    ["declaration_missing", "nexus.deploy.json"],
    ["declaration_invalid", "不合形"],
    ["nothing_to_rollback", "没有上一次发成的提交"],
    ["server_unreachable", "连不上这台服务器"],
  ];

  it("七个码各有自己的说法，七句互不相同", () => {
    const sentences = REASONS.map(([reason]) => reasonSentence(reason));
    for (const [reason, word] of REASONS) expect(reasonSentence(reason), reason).toContain(word);
    expect(new Set(sentences).size).toBe(REASONS.length);
  });

  it("迁移预告的三种说法：算不出、没有新增、有几个（设计 06b「页面」）", () => {
    expect(migrationsSentence(null)).toContain("没有可预告的迁移");
    expect(migrationsSentence([])).toBe("这次没有新增迁移脚本");
    expect(migrationsSentence(["migrations/001_x.sql", "migrations/002_y.sql"])).toBe(
      "待执行的迁移的预告 2 个",
    );
  });
});

describe("发布的结果怎么说（规格 RL-45、RL-52、RL-66）", () => {
  it("成功：绿的话加发成的提交前七位", () => {
    expect(releaseOutcome(release())).toEqual({
      tone: "ok",
      title: "发布成功",
      detail: `线上是提交 ${COMMIT.slice(0, 7)}`,
    });
  });

  it("失败：原因加「已切回上一版」或「没有切回」，看 switchedBack", () => {
    const failed = release({ status: "failed", step: "health", reason: "健康检查没有成" });
    expect(releaseOutcome({ ...failed, switchedBack: true })).toEqual({
      tone: "fail",
      title: "发布失败，已切回上一版",
      detail: "健康检查没有成",
    });
    expect(releaseOutcome({ ...failed, switchedBack: false })).toEqual({
      tone: "fail",
      title: "发布失败，没有切回",
      detail: "健康检查没有成",
    });
  });

  it("在跑：说停在哪一步；被打断：平台写的原因照转述", () => {
    expect(releaseOutcome(release({ status: "running", step: "switch", finishedAt: "" }))).toEqual({
      tone: "warn",
      title: "正在切换",
      detail: "",
    });
    expect(
      releaseOutcome(release({ status: "interrupted", reason: "平台重启时这次发布被打断了" })),
    ).toEqual({ tone: "neutral", title: "发布被打断", detail: "平台重启时这次发布被打断了" });
  });

  it("绑定行里那一句是短的；在跑带步名", () => {
    expect(lastReleaseLabel(release())).toBe("成功");
    expect(lastReleaseLabel(release({ status: "failed", switchedBack: true }))).toBe(
      "失败，已切回上一版",
    );
    expect(lastReleaseLabel(release({ status: "failed", switchedBack: false }))).toBe(
      "失败，没有切回",
    );
    expect(lastReleaseLabel(release({ status: "running", step: "fetch" }))).toBe("在跑（取码）");
    expect(lastReleaseLabel(release({ status: "interrupted" }))).toBe("被打断");
  });

  it("七步的名字、次序、五种结局、三种触发都有给人看的词", () => {
    expect(STEP_ORDER.map((name) => STEP_LABELS[name])).toEqual([
      "取码",
      "构建",
      "迁移",
      "切换",
      "重启",
      "健康检查",
      "收尾",
    ]);
    expect(Object.keys(STEP_STATUS_INFO).sort()).toEqual(
      ["pending", "running", "passed", "failed", "skipped"].sort(),
    );
    expect(Object.keys(TRIGGER_LABELS).sort()).toEqual(["person", "auto", "rollback"].sort());
    for (const info of Object.values(STEP_STATUS_INFO))
      expect(info.label.length).toBeGreaterThan(1);
  });

  it("提交号给人看前七位（工程详情那边是前八位）", () => {
    expect(shortReleaseCommit(COMMIT)).toBe("0123456");
    expect(shortReleaseCommit("abc")).toBe("abc");
  });
});

describe("页面把两个模块的数据拼起来（规格 RL-64）", () => {
  it("绑定按服务器分组：清单一次取全，各张卡拿自己那几条；次序不动", () => {
    const a1 = binding({ id: "a1", serverId: "A" });
    const b1 = binding({ id: "b1", serverId: "B" });
    const a2 = binding({ id: "a2", serverId: "A" });
    const grouped = groupBindingsByServer([a1, b1, a2]);
    expect(grouped.get("A")).toEqual([a1, a2]);
    expect(grouped.get("B")).toEqual([b1]);
    expect(grouped.has("C")).toBe(false);
    expect(groupBindingsByServer([]).size).toBe(0);
  });

  it("在途的里最早发起的那一条被自动盯上；没有在途的是 undefined", () => {
    const later = release({
      id: "later",
      status: "running",
      startedAt: "2026-11-30T02:00:00.000Z",
    });
    const earlier = release({
      id: "earlier",
      status: "running",
      startedAt: "2026-11-30T01:00:00.000Z",
    });
    const done = release({ id: "done", startedAt: "2026-11-30T00:00:00.000Z" });
    expect(oldestRunning([later, done, earlier])?.id).toBe("earlier");
    expect(oldestRunning([done])).toBeUndefined();
    expect(oldestRunning([])).toBeUndefined();
  });

  it("历史的查询串只带设了的过滤和游标（空串是「不限」，契约里可省、给了会被判 400）", () => {
    expect(historyQuery({ projectId: "", serverId: "", status: "" })).toEqual({});
    expect(historyQuery({ projectId: "p", serverId: "", status: "failed" }, "cur")).toEqual({
      projectId: "p",
      status: "failed",
      cursor: "cur",
    });
    expect(historyQuery({ projectId: "", serverId: "s", status: "" })).toEqual({ serverId: "s" });
  });

  it("缓存的键：进度区和绑定行读同一条发布记录（同一个键）；历史按键的前缀一并作废", () => {
    expect(bindingsKey[0]).toBe("deploy");
    const filter = { projectId: "p", serverId: "", status: "running" as const };
    expect(historyKey(filter, "").slice(0, 2)).toEqual(["deploy", "history"]);
    expect(historyKey(filter, "")).not.toEqual(historyKey(filter, "next"));
  });
});

describe("发布域的五个失败码翻成人话（docs/spec/release.md 错误码表）", () => {
  const failure = (patch: Partial<ApiFailure>): ApiFailure => ({
    status: 409,
    code: "deploy_release_in_flight",
    message: "服务器的那句",
    requestId: "r-1",
    ...patch,
  });
  const CODES = [
    ["deploy_binding_disabled", 409, "这条绑定已停用", "恢复"],
    ["deploy_release_in_flight", 409, "有发布还在跑", "收场"],
    ["deploy_server_unreachable", 409, "连不上这台服务器", "应用根目录"],
    ["deploy_declaration_invalid", 422, "部署声明没有过", "nexus.deploy.json"],
    ["deploy_nothing_to_rollback", 409, "没有可回退的版本", "上一次发成的提交"],
  ] as const;

  it.each(CODES)("%s 说得出是哪一种、下一步做什么", (code, status, title, word) => {
    const text = explainFailure(failure({ code, status }));
    expect(text.title).toBe(title);
    expect(text.detail).toContain(word);
    // 都是预期内的失败：说清楚怎么办就好，不带请求号。
    expect(text.requestId).toBeUndefined();
  });

  it("有发布在跑的那个码发起和移除绑定共用：两处都说到", () => {
    const detail = explainFailure(failure({ code: "deploy_release_in_flight" })).detail;
    expect(detail).toContain("等它收场再发");
    expect(detail).toContain("移除这条绑定");
  });

  it("连不上的那个码三样原因都说到（规格 RL-35：连不上、没配钥匙、没填应用根目录并成一个码）", () => {
    const detail = explainFailure(failure({ code: "deploy_server_unreachable" })).detail;
    expect(detail).toContain("部署钥匙");
    expect(detail).toContain("应用根目录");
  });
});
