import { describe, expect, it } from "vitest";
import {
  attemptLabel,
  dataJobsGate,
  dataJobsKeys,
  downloadUrl,
  isOpenJob,
  jobActions,
  jobBytesLine,
  jobMoments,
  jobServerLine,
  jobStatusInfo,
  offersDownload,
  POLL_MS,
  splitJobs,
  upsertJob,
  type DataJob,
} from "./data-jobs.ts";
import { NETWORK_FAILURE } from "./failure.ts";
import type { ProjectDetail } from "./projects.ts";
import { formatSize } from "./sessions.ts";

const PROJECT = "1a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d";

/** 一条工单，恰好十五个键（规格「几样形状」）；默认是一条排队中的导入。 */
const job = (patch: Partial<DataJob> = {}): DataJob => ({
  id: "0f0a1c2e-3b4d-4e5f-8a9b-0c1d2e3f4a5b",
  projectId: PROJECT,
  kind: "ingest",
  filename: "订单.xlsx",
  status: "queued",
  size: 3 * 1024,
  declaredBytes: 3 * 1024,
  reason: "",
  params: null,
  createdById: null,
  attempt: 1,
  createdAt: "2026-12-04T10:00:00Z",
  startedAt: null,
  finishedAt: null,
  serverName: "",
  ...patch,
});

describe("状态徽章的口径（规格 DJ-78 的中文状态）", () => {
  it.each([
    ["receiving", "warn", "收件中"],
    ["queued", "neutral", "排队"],
    ["running", "warn", "在跑"],
    ["done", "ok", "完成"],
    ["failed", "fail", "失败"],
    ["canceled", "neutral", "已取消"],
  ] as const)("%s → %s / %s", (status, tone, label) => {
    expect(jobStatusInfo(status)).toEqual({ tone, label });
  });

  it("在途是收件中、排队、在跑三种；清单按状态分成两块、次序不动", () => {
    const jobs = [
      job({ id: "a", status: "running" }),
      job({ id: "b", status: "done" }),
      job({ id: "c", status: "receiving" }),
      job({ id: "d", status: "failed" }),
      job({ id: "e", status: "queued" }),
      job({ id: "f", status: "canceled" }),
    ];
    for (const row of jobs)
      expect(isOpenJob(row)).toBe(["receiving", "queued", "running"].includes(row.status));
    const { open, settled } = splitJobs(jobs);
    expect(open.map((row) => row.id)).toEqual(["a", "c", "e"]);
    expect(settled.map((row) => row.id)).toEqual(["b", "d", "f"]);
    expect(splitJobs([])).toEqual({ open: [], settled: [] });
  });
});

describe("行内容怎么拼（设计 09「页面」的「一行」）", () => {
  it("字节数走会话页那一支 formatSize：KB/MB/GB、1024 进位（审查 D-05，口径 ③）", () => {
    // 这一支自己的用例在 sessions.test.ts；这里钉的是数据页和它一字不差、不再有第二支。
    expect(
      [
        0,
        512,
        1023,
        1024,
        1536,
        10 * 1024,
        1.2 * 1024 * 1024,
        3 * 1024 * 1024,
        1024 * 1024 * 1024,
      ].map((bytes) => formatSize(bytes)),
    ).toEqual([
      "0 B",
      "512 B",
      "1023 B",
      "1.0 KB",
      "1.5 KB",
      "10 KB",
      "1.2 MB",
      "3.0 MB",
      "1.0 GB",
    ]);
  });

  it("已收和申报：导入说了已收，申报了长度才加申报；导出完成后是成品大小，没完成没有数可说", () => {
    expect(jobBytesLine(job({ size: 1.2 * 1024 * 1024, declaredBytes: 3 * 1024 * 1024 }))).toBe(
      "已收 1.2 MB，申报 3.0 MB",
    );
    expect(jobBytesLine(job({ size: 512, declaredBytes: 0 }))).toBe("已收 512 B");
    expect(
      jobBytesLine(
        job({ kind: "export", status: "done", size: 2 * 1024 * 1024, declaredBytes: 0 }),
      ),
    ).toBe("成品 2.0 MB");
    // 成品过了 1 GiB 说 GB，不再是「1024.0 MB」。
    expect(jobBytesLine(job({ kind: "export", status: "done", size: 1024 ** 3 }))).toBe(
      "成品 1.0 GB",
    );
    expect(jobBytesLine(job({ kind: "export", status: "failed", size: 0 }))).toBe("");
    expect(jobBytesLine(job({ kind: "export", status: "queued", size: 0 }))).toBe("");
  });

  it("派给了哪台：派出去了（serverName 非空）才说；还没派或派不出去不说", () => {
    expect(jobServerLine(job({ serverName: "" }))).toBe("");
    expect(jobServerLine(job({ serverName: "演示机" }))).toBe("派给了 演示机");
  });

  it("时间：提交必有，收场有才列", () => {
    expect(jobMoments(job())).toEqual([{ label: "提交", at: "2026-12-04T10:00:00Z" }]);
    expect(jobMoments(job({ finishedAt: "2026-12-04T10:01:00Z" }))).toEqual([
      { label: "提交", at: "2026-12-04T10:00:00Z" },
      { label: "收场", at: "2026-12-04T10:01:00Z" },
    ]);
  });

  it("第几次尝试：重试过的才说", () => {
    expect(attemptLabel(job())).toBe("");
    expect(attemptLabel(job({ attempt: 3 }))).toBe("第 3 次");
  });
});

describe("一个状态下给哪些操作（设计 09「页面」的「取消」「重试」「取走」）", () => {
  it.each([
    ["ingest", "receiving", ["cancel"]],
    ["ingest", "queued", ["cancel"]],
    ["ingest", "running", []],
    ["ingest", "done", []],
    ["ingest", "failed", ["retry"]],
    // 已取消的导入不给「重试」（2026-12-04 T-0090 审查 D-01）：取消时暂存里的文件已删，点了必被拒；已取消的导出照给。
    ["ingest", "canceled", []],
    ["export", "canceled", ["retry"]],
    ["export", "failed", ["retry"]],
    ["export", "done", []],
  ] as const)("%s %s → %j", (kind, status, actions) => {
    expect(jobActions(job({ kind, status }))).toEqual(actions);
  });

  it("取走只给已完成的导出", () => {
    expect(offersDownload(job({ kind: "export", status: "done" }))).toBe(true);
    expect(offersDownload(job({ kind: "export", status: "failed" }))).toBe(false);
    expect(offersDownload(job({ kind: "ingest", status: "done" }))).toBe(false);
  });
});

describe("动作带回的那条写回清单", () => {
  it("已有的原位换掉，别的行不动；新来的接在末尾", () => {
    const a = job({ id: "a", status: "queued" });
    const b = job({ id: "b", status: "failed" });
    const moved = job({ id: "a", status: "canceled" });
    expect(upsertJob([a, b], moved)).toEqual([moved, b]);
    expect(upsertJob([a], b)).toEqual([a, b]);
    // 输入不被改动。
    expect(a.status).toBe("queued");
  });
});

describe("取走的直链（铁律 2 的例外：地址字面量只有这一处，类型钉在生成的 paths 上）", () => {
  it("指向取件那条路由，编号按路径编码", () => {
    expect(downloadUrl("0f0a1c2e-3b4d")).toBe("/api/v1/data-jobs/0f0a1c2e-3b4d/download");
    expect(downloadUrl("a/b")).toBe("/api/v1/data-jobs/a%2Fb/download");
    // 页面自己的源：相对地址，不带域名。
    expect(downloadUrl("x").startsWith("/")).toBe(true);
  });
});

describe("进门的判定（看不见和不存在回同一个 404，规格 DJ-58）", () => {
  // 门只看拿没拿到、是不是 not_found，不看工程记录的内容：造一条最小的。
  const detail = { project: { id: PROJECT } } as unknown as { project: ProjectDetail };

  it("不是编号的形状就不问接口，按不存在处理", () => {
    expect(dataJobsGate("not-a-id", undefined)).toEqual({ kind: "missing" });
  });

  it("还在取、取到了、看不见、别的失败各有各的结局", () => {
    expect(dataJobsGate(PROJECT, undefined)).toEqual({ kind: "pending" });
    expect(dataJobsGate(PROJECT, { ok: true, data: detail })).toMatchObject({ kind: "ready" });
    expect(
      dataJobsGate(PROJECT, {
        ok: false,
        failure: { status: 404, code: "not_found", message: "", requestId: "r-1" },
        details: {},
      }),
    ).toEqual({ kind: "missing" });
    const failed = dataJobsGate(PROJECT, { ok: false, failure: NETWORK_FAILURE, details: {} });
    expect(failed.kind).toBe("failed");
    expect(failed.kind === "failed" && failed.explanation.title).toBe("连不上服务器");
  });
});

describe("轮询与缓存键", () => {
  it("5 秒一轮（规格 DJ-80 的初值）；清单按工程一条键", () => {
    expect(POLL_MS).toBe(5000);
    expect(dataJobsKeys.list(PROJECT)).toEqual(["data-jobs", PROJECT, "list"]);
  });
});
