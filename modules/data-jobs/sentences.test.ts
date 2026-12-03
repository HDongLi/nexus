import { describe, expect, it } from "vitest";
import { ExecutorError } from "@nexus/servers";
import {
  DISK_WRITE_SENTENCE,
  FINISH_MOVE_FAILED_SENTENCE,
  NAME_UNUSABLE_SENTENCE,
  NO_TARGET_SENTENCES,
  TARGET_MOVED_SENTENCE,
  diskWriteSentence,
  errorFacts,
  executorErrorFacts,
  shortReadSentence,
  stepFailure,
  verdictOfCall,
} from "./sentences.ts";

/**
 * 工程回应到 cause 的归族（规格 DJ-51、DJ-70、DJ-71；裁决 4），各步失败的翻法。表驱动，不碰数据库。
 */

const err = (kind: ExecutorError["kind"], exitCode: number | null = null) =>
  new ExecutorError({
    kind,
    exitCode,
    stderr: "",
    command: ["bash", "-c", "script", "nexus-datajob"],
  });

describe("⑤ 的结果怎么读", () => {
  const minutes = 5;

  it("退出 0 才读最后一行的状态码：200 成功；404 没接入；别的 bad_response；000 没回应；没有状态码 bad_response", () => {
    expect(
      verdictOfCall(undefined, '{"ok":true}\n200\n', "ingest", minutes * 60_000),
    ).toMatchObject({
      status: 200,
      failure: undefined,
      body: '{"ok":true}',
    });
    expect(verdictOfCall(undefined, "not found\n404\n", "ingest", 0)).toMatchObject({
      status: 404,
      failure: { cause: "not_connected", sentence: "工程没有接导入接口" },
    });
    expect(verdictOfCall(undefined, "boom\n500\n", "export", 0)).toMatchObject({
      status: 500,
      failure: { cause: "bad_response", sentence: "工程的导出接口回应了 HTTP 500" },
    });
    expect(verdictOfCall(undefined, "\n000\n", "ingest", 0)).toMatchObject({
      status: 0,
      failure: { cause: "unreachable" },
    });
    expect(verdictOfCall(undefined, "garbage\n", "ingest", 0)).toMatchObject({
      status: undefined,
      failure: { cause: "bad_response", sentence: "工程的导入接口没有带回状态码" },
    });
  });

  it("正文只留前 4 KiB", () => {
    const big = "x".repeat(10_000);
    expect(verdictOfCall(undefined, `${big}\n200\n`, "ingest", 0).body).toHaveLength(4096);
  });

  it("执行器拒绝成 timed_out 是超时；remote_failed 且退出 4 也是超时（工具自己的时限）", () => {
    expect(
      verdictOfCall(err("timed_out"), undefined, "ingest", minutes * 60_000).failure,
    ).toMatchObject({
      cause: "timeout",
      sentence: "工程的导入接口 5 分钟内没有回应",
    });
    expect(verdictOfCall(err("remote_failed", 4), undefined, "export", 0).failure).toMatchObject({
      cause: "timeout",
    });
  });

  it("连不上那一族、脚本退出 3 或 5 是 unreachable；其余退出码也归 unreachable", () => {
    for (const kind of [
      "unreachable",
      "auth_rejected",
      "host_unknown",
      "host_key_mismatch",
    ] as const)
      expect(verdictOfCall(err(kind, 255), undefined, "ingest", 0).failure, kind).toMatchObject({
        cause: "unreachable",
        sentence: "连不上工程所在的服务器",
      });
    expect(verdictOfCall(err("remote_failed", 3), undefined, "ingest", 0).failure).toMatchObject({
      cause: "unreachable",
      sentence: "连不上工程的数据接口",
    });
    expect(verdictOfCall(err("remote_failed", 5), undefined, "ingest", 0).failure?.cause).toBe(
      "unreachable",
    );
    expect(verdictOfCall(err("remote_failed", 1), undefined, "ingest", 0).failure).toMatchObject({
      cause: "unreachable",
      sentence: "连不上工程所在的服务器",
    });
    expect(verdictOfCall(err("unavailable"), undefined, "ingest", 0).failure?.cause).toBe(
      "unreachable",
    );
  });
});

describe("别的步骤失败（裁决 4：传不过去、取不回来、连不上都归 unreachable）", () => {
  it("超时说这一步的上限；连不上那一族一句；其余说这一步没有成", () => {
    expect(stepFailure("upload", err("timed_out"), 30_000)).toMatchObject({
      cause: "unreachable",
      sentence: "把文件传到服务器超过了 30 秒的时限",
    });
    expect(stepFailure("download", err("unreachable"), 0)).toMatchObject({
      cause: "unreachable",
      sentence: "连不上工程所在的服务器",
    });
    expect(stepFailure("download", err("remote_failed", 1), 0)).toMatchObject({
      cause: "unreachable",
      sentence: "把成品从服务器取回没有成",
    });
    expect(stepFailure("mkdir", new Error("x"), 0).cause).toBe("unreachable");
  });

  it("收不全和没有目标的话", () => {
    expect(shortReadSentence(4096, 262144)).toBe("文件没收完：收到 4096 字节，申报 262144 字节");
    expect(Object.keys(NO_TARGET_SENTENCES)).toHaveLength(6);
  });
});

describe("审查修回来的两句和进日志的样子（2026-12-03 D-06、D-07、D-09）", () => {
  it("执行器的错进日志只留类别和退出码：命令里的交接目录、标准错误里的主机都不在里面", () => {
    const error = new ExecutorError({
      kind: "unreachable",
      exitCode: 255,
      stderr: "ssh: connect to host app-host.example port 22: Connection refused",
      command: ["sh", "-c", 'rm -rf -- "$1"', "nexus-datajob", "/srv/apps/p/data-jobs/j"],
    });
    const facts = executorErrorFacts(error);
    expect(facts).toEqual({ kind: "unreachable", exitCode: 255 });
    const text = JSON.stringify(facts);
    for (const secret of ["/srv/apps", "app-host.example", "rm -rf"]) {
      expect(text.includes(secret), secret).toBe(false);
    }
  });

  it("写暂存盘没成的原因句：名字太长说实话，其余说磁盘和目录", () => {
    expect(diskWriteSentence(Object.assign(new Error("x"), { code: "ENAMETOOLONG" }))).toBe(
      NAME_UNUSABLE_SENTENCE,
    );
    expect(diskWriteSentence(Object.assign(new Error("x"), { code: "ENOSPC" }))).toBe(
      DISK_WRITE_SENTENCE,
    );
    expect(diskWriteSentence(new Error("x"))).toBe(DISK_WRITE_SENTENCE);
    expect(diskWriteSentence(undefined)).toBe(DISK_WRITE_SENTENCE);
  });

  it("领单之后绑定变了的那句：说请重试；收口改名没成的那句：说会话还在", () => {
    expect(TARGET_MOVED_SENTENCE).toContain("请重试");
    expect(FINISH_MOVE_FAILED_SENTENCE).toContain("会话还在");
  });

  it("平台自己出的错进日志只留 code、syscall、类名：消息、路径、调用栈都不在（2026-12-04 审查复核新出的问题 2）", () => {
    const moved = Object.assign(
      new Error(
        "EPERM: operation not permitted, rename 'D:\\staging\\sessions\\ab\\data' -> 'D:\\staging\\jobs\\j\\a*b?'",
      ),
      {
        code: "EPERM",
        syscall: "rename",
        path: "D:\\staging\\sessions\\ab\\data",
        dest: "D:\\staging\\jobs\\j\\a*b?",
      },
    );
    expect(errorFacts(moved)).toEqual({ name: "Error", code: "EPERM", syscall: "rename" });
    // 数据库那一类的错只有 SQLSTATE 码，也留着；没有码的普通错只留类名；不是 Error 的什么都不留。
    expect(errorFacts(Object.assign(new Error("duplicate key"), { code: "23505" }))).toEqual({
      name: "Error",
      code: "23505",
    });
    expect(errorFacts(new TypeError("x is not a function"))).toEqual({ name: "TypeError" });
    expect(errorFacts("just a string")).toEqual({});
    expect(errorFacts(undefined)).toEqual({});
    // 码不是字符串也不是数字的（有的库把 code 放成对象）不留，免得把别的东西带进日志。
    expect(errorFacts(Object.assign(new Error("x"), { code: { path: "/srv" } }))).toEqual({
      name: "Error",
    });
  });
});
