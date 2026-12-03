import { describe, expect, it } from "vitest";
import { eventName, moduleName } from "@nexus/contracts";
import {
  CALL_SCRIPT,
  EXPORT_PATH,
  INGEST_PATH,
  MKDIR_SCRIPT,
  REMOVE_SCRIPT,
  SCRIPTS,
  STAT_SCRIPT,
  exportRequestBody,
  handoffDirOf,
  handoffFileOf,
  handoffRequestDirOf,
  handoffRequestFileOf,
  ingestRequestBody,
  remoteCommand,
  scriptOf,
} from "./remote.ts";

/**
 * 四支脚本的静态断言和远端路径的拼法（规格 DJ-46、DJ-68、DJ-72；设计 09「派工那一跳」）。不碰数据库、不起进程。
 * 真脚本对着本地 HTTP 服务跑的那一份在 apps/api/src/data-jobs-probe.integration.test.ts。
 */

const P = "1f0e0d0c-0b0a-4908-8706-050403020101";
const J = "0f0e0d0c-0b0a-4908-8706-050403020100";

describe("四支脚本", () => {
  it('恰好四支；rm -rf 只出现在删除那一支；没有 sudo；参数只经 "$n"', () => {
    expect(Object.keys(SCRIPTS).sort()).toEqual(["call", "mkdir", "remove", "stat"]);
    for (const [name, script] of Object.entries(SCRIPTS)) {
      expect(script.includes("sudo"), name).toBe(false);
      expect(script.includes("$@"), name).toBe(false);
      // 参数不拼进源码：脚本里出现的 `$` 后面只跟数字、`(`（命令替换）或已定义的变量名。
      for (const matched of script.matchAll(/\$(\w+)/g)) {
        expect(/^\d+$|^[a-z_]+$/i.test(matched[1] ?? ""), `${name}: ${matched[0]}`).toBe(true);
      }
      expect(script.includes("rm -rf"), name).toBe(name === "remove");
    }
  });

  it("两个请求头的名字和值只出现在调工程那一支里（规格 DJ-72）", () => {
    expect(CALL_SCRIPT).toContain("X-Nexus-User: nexus-queue");
    expect(CALL_SCRIPT).toContain("X-Nexus-Role: admin");
    for (const name of ["mkdir", "stat", "remove"] as const) {
      expect(SCRIPTS[name].includes("X-Nexus"), name).toBe(false);
      expect(SCRIPTS[name].includes("nexus-queue"), name).toBe(false);
    }
    // 三级工具：curl、wget、bash 的 /dev/tcp 都在，次序是 curl、wget、/dev/tcp。
    expect(CALL_SCRIPT.indexOf("command -v curl")).toBeLessThan(
      CALL_SCRIPT.indexOf("command -v wget"),
    );
    expect(CALL_SCRIPT.indexOf("command -v wget")).toBeLessThan(CALL_SCRIPT.indexOf("/dev/tcp"));
    expect(CALL_SCRIPT).toContain("--data-binary");
    expect(CALL_SCRIPT).toContain("--post-file");
    // 退出码：0 拿到状态码、3 连不上、4 工具超时、5 没工具（正文在前、状态码在最后一行）。
    expect(CALL_SCRIPT).toContain("28) exit 4");
    expect(CALL_SCRIPT).toContain("head -c 4096");
  });

  it("脚本名里没有 ${，String.raw 里的反斜杠原样留着", () => {
    for (const script of Object.values(SCRIPTS)) expect(script.includes("${")).toBe(false);
    expect(CALL_SCRIPT).toContain("\\r\\n");
  });

  it("只有调工程那支用 bash 起；命令是 [sh 或 bash, -c, 脚本, nexus-datajob, 参数…]", () => {
    expect(remoteCommand(CALL_SCRIPT, "8080", "/api/ingest", "/tmp/r.json", "1800")).toEqual([
      "bash",
      "-c",
      CALL_SCRIPT,
      "nexus-datajob",
      "8080",
      "/api/ingest",
      "/tmp/r.json",
      "1800",
    ]);
    expect(remoteCommand(MKDIR_SCRIPT, "/srv/x")[0]).toBe("sh");
    expect(remoteCommand(STAT_SCRIPT, "/srv/x")[0]).toBe("sh");
    expect(remoteCommand(REMOVE_SCRIPT, "/srv/x")[0]).toBe("sh");
    expect(scriptOf(remoteCommand(STAT_SCRIPT, "/a"))).toBe("stat");
    expect(scriptOf(["sh", "-c", "echo hi"])).toBeUndefined();
    expect(scriptOf(["sh", "-c", 'rm -rf -- "$1"', "nexus-datajob", "/a"])).toBe("remove");
  });

  it("看成品：在且非空退出 0、不在退出 3、空文件退出 4", () => {
    expect(STAT_SCRIPT).toContain("exit 3");
    expect(STAT_SCRIPT).toContain("exit 4");
    expect(STAT_SCRIPT).toContain('[ -s "$1" ]');
  });
});

describe("交接路径", () => {
  it("由应用根目录、工程编号、工单编号拼成；应用根目录是 / 时不多一个斜杠", () => {
    expect(handoffDirOf("/srv/apps", P, J)).toBe(`/srv/apps/${P}/data-jobs/${J}`);
    expect(handoffDirOf("/", P, J)).toBe(`/${P}/data-jobs/${J}`);
    expect(handoffFileOf(`/srv/apps/${P}/data-jobs/${J}`, "a.pdf")).toBe(
      `/srv/apps/${P}/data-jobs/${J}/a.pdf`,
    );
  });

  it("编号不合成式、应用根目录带 .. 或怪字符、文件名带分隔符就抛", () => {
    expect(() => handoffDirOf("/srv/apps", "not-a-uuid", J)).toThrow("工程编号");
    expect(() => handoffDirOf("/srv/apps", P, "../../x")).toThrow("工单编号");
    expect(() => handoffDirOf("/srv/../etc", P, J)).toThrow("应用根目录");
    expect(() => handoffDirOf("/srv/apps;rm", P, J)).toThrow("应用根目录");
    expect(() => handoffFileOf("/srv/x", "a/b.pdf")).toThrow("文件名");
    expect(() => handoffFileOf("/srv/x", "..")).toThrow("文件名");
    // 平台保留的子目录名 .nexus 不给上传的文件用（2026-12-03 审查 D-01），它在 Windows 上的短名 NEXUS~1 这一族也是（2026-12-04）。
    for (const name of [".nexus", ".NEXUS", ".nexus...", "NEXUS~1", "nexus~2."])
      expect(() => handoffFileOf("/srv/x", name)).toThrow("文件名");
  });

  it("服务器上的请求体文件在交接目录下平台自己的子目录 .nexus/ 里，不和上传的文件同一层；备目录那支连它一起建（审查 D-01）", () => {
    const dir = handoffDirOf("/srv/apps", P, J);
    expect(handoffRequestDirOf(dir)).toBe(`${dir}/.nexus`);
    expect(handoffRequestFileOf(dir)).toBe(`${dir}/.nexus/request.json`);
    // 上传的文件叫 request.json 时两者的路径不等。
    expect(handoffFileOf(dir, "request.json")).toBe(`${dir}/request.json`);
    expect(handoffFileOf(dir, "request.json")).not.toBe(handoffRequestFileOf(dir));
    expect(MKDIR_SCRIPT).toContain('mkdir -p -- "$1"');
    expect(MKDIR_SCRIPT).toContain('mkdir -p -- "$2"');
    // 第二个参数可省。
    expect(MKDIR_SCRIPT).toContain('[ "$#" -lt 2 ] || mkdir -p -- "$2"');
  });

  it("bash 那一级：读回应的那一支先起、再发请求头和请求体；写请求体失败不算错（审查 D-08）", () => {
    const level = CALL_SCRIPT.slice(CALL_SCRIPT.indexOf("/dev/tcp"));
    const reader = level.indexOf('cat <&3 > "$3.response" 2>/dev/null & reader=$!');
    const headers = level.indexOf('printf "POST %s HTTP/1.0');
    const body = level.indexOf('cat -- "$3" >&3 2>/dev/null || :');
    const wait = level.indexOf('wait "$reader" 2>/dev/null || :');
    expect(reader).toBeGreaterThan(0);
    expect(headers).toBeGreaterThan(reader);
    expect(body).toBeGreaterThan(headers);
    expect(wait).toBeGreaterThan(body);
    // 临时文件用完删掉；只删这一个文件，不递归。
    expect(level).toContain('rm -f -- "$3.response"');
  });
});

describe("请求体（规格 DJ-68、DJ-69）", () => {
  it("导入恰好两个键", () => {
    expect(JSON.parse(ingestRequestBody("/srv/x/a.pdf", "a.pdf"))).toEqual({
      staged_path: "/srv/x/a.pdf",
      filename: "a.pdf",
    });
  });
  it("导出：两个平台键加业务参数并排；业务参数里的 out_path、filename 盖不掉平台的", () => {
    expect(
      JSON.parse(
        exportRequestBody("/srv/x/out.zip", "out.zip", {
          ids: [1],
          out_path: "/evil",
          filename: "evil",
        }),
      ),
    ).toEqual({ out_path: "/srv/x/out.zip", filename: "out.zip", ids: [1] });
    expect(JSON.parse(exportRequestBody("/srv/x/out.zip", "out.zip", null))).toEqual({
      out_path: "/srv/x/out.zip",
      filename: "out.zip",
    });
    expect(INGEST_PATH).toBe("/api/ingest");
    expect(EXPORT_PATH).toBe("/api/export");
  });
});

describe("模块名与事件名过形状闸（规格勘误：data-jobs 不是驼峰）", () => {
  it("moduleName、eventName 都放行", () => {
    expect(moduleName.safeParse("data-jobs").success).toBe(true);
    expect(moduleName.safeParse("dataJobs").success).toBe(false);
    expect(eventName.safeParse("data-jobs.job.queued").success).toBe(true);
    expect(eventName.safeParse("dataJobs.job.queued").success).toBe(false);
  });
});
