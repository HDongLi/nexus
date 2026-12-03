import { DEFAULT_TUNING } from "@nexus/project-docs";
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.ts";

/**
 * 边缘 nginx 模板的 `/git/` 一段（规格 GA-36，设计 07「边缘模板的 /git/ 一段」，2026-12-02），
 * 和 `/api/` 一段的请求体上限对工程文档一片的上限（规格 PD-18，设计 10「配置」，2026-12-03 T-0091）。
 * 只读仓里的模板文件，不碰数据库、不起 nginx：真机上经边缘的一次大推送、一次超时留到发布前。
 */

const TEMPLATE = new URL("../../../infra/nginx/edge.conf.example", import.meta.url);

/** 模板里一个 `location <前缀> { … }` 段的正文：按花括号配对截到这一段的右花括号。 */
function locationBlock(text: string, prefix: string): string {
  const start = text.indexOf(`location ${prefix} {`);
  if (start < 0) throw new Error(`模板里没有 location ${prefix}`);
  let depth = 0;
  for (let i = text.indexOf("{", start); i < text.length; i++) {
    if (text[i] === "{") depth += 1;
    if (text[i] === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  throw new Error(`location ${prefix} 没有收尾的花括号`);
}

/** 一段里某条指令的值（去掉行尾分号和注释）。没有就 undefined。 */
function directive(block: string, name: string): string | undefined {
  const matched = new RegExp(`^\\s*${name}\\s+([^;]+);`, "m").exec(block);
  return matched?.[1]?.trim();
}

/** nginx 的时长写法：`660s`、`1h`、`2m`，换成秒。 */
function seconds(value: string): number {
  const matched = /^(\d+)(ms|s|m|h)?$/u.exec(value);
  if (!matched) throw new Error(`看不懂 nginx 的时长：${value}`);
  const scale = { "": 1, ms: 0.001, s: 1, m: 60, h: 3600 }[matched[2] ?? ""];
  return Number(matched[1]) * (scale ?? 1);
}

/** nginx 的大小写法：`520m`、`1g`、`1048576`，换成字节。 */
function bytes(value: string): number {
  const matched = /^(\d+)(k|m|g)?$/iu.exec(value);
  if (!matched) throw new Error(`看不懂 nginx 的大小：${value}`);
  const scale = { "": 1, k: 1024, m: 1024 * 1024, g: 1024 ** 3 }[matched[2]?.toLowerCase() ?? ""];
  return Number(matched[1]) * (scale ?? 1);
}

describe("边缘模板的 /git/ 一段（规格 GA-36）", () => {
  it("转给和 /api/ 同一个上游，到上游用 HTTP/1.1，Authorization 透传，请求和响应都不缓冲", async () => {
    const text = await readFile(TEMPLATE, "utf8");
    const git = locationBlock(text, "/git/");
    const api = locationBlock(text, "/api/");
    expect(directive(git, "proxy_pass")).toBe(directive(api, "proxy_pass"));
    expect(directive(git, "proxy_http_version")).toBe("1.1");
    expect(directive(git, "proxy_set_header Authorization")).toBe("$http_authorization");
    expect(directive(git, "proxy_request_buffering")).toBe("off");
    expect(directive(git, "proxy_buffering")).toBe("off");
    expect(directive(git, "proxy_cache")).toBe("off");
  });

  it("两个数值不低于后端两个上限的缺省值：读写超时 ≥ GIT_TIMEOUT_SECONDS，请求体上限 ≥ GIT_MAX_BODY_MIB", async () => {
    const text = await readFile(TEMPLATE, "utf8");
    const git = locationBlock(text, "/git/");
    const config = loadConfig({});
    expect(seconds(directive(git, "proxy_read_timeout") ?? "0")).toBeGreaterThanOrEqual(
      config.GIT_TIMEOUT_SECONDS,
    );
    expect(seconds(directive(git, "proxy_send_timeout") ?? "0")).toBeGreaterThanOrEqual(
      config.GIT_TIMEOUT_SECONDS,
    );
    expect(bytes(directive(git, "client_max_body_size") ?? "0")).toBeGreaterThanOrEqual(
      config.GIT_MAX_BODY_MIB * 1024 * 1024,
    );
  });
});

describe("边缘模板的 /api/ 一段（规格 PD-18；设计 10「配置」）", () => {
  it("请求体上限不低于工程文档一片的上限的缺省值：调大 chunkMaxBytes 的人会在这里红一次，想起来改模板", async () => {
    const text = await readFile(TEMPLATE, "utf8");
    const api = locationBlock(text, "/api/");
    expect(bytes(directive(api, "client_max_body_size") ?? "0")).toBeGreaterThanOrEqual(
      DEFAULT_TUNING.chunkMaxBytes,
    );
  });
});

describe("边缘模板的数据工单两段（数据工单规格 DJ-67、DJ-72；设计 09「认证两边」，2026-12-03 T-0089）", () => {
  it("/api/datajobs：转给和 /api/ 同一个上游，HTTP/1.1，请求和响应都不缓冲，请求体不设限（0），读写超时不低于 600 秒", async () => {
    const text = await readFile(TEMPLATE, "utf8");
    const jobs = locationBlock(text, "/api/datajobs");
    const api = locationBlock(text, "/api/");
    expect(directive(jobs, "proxy_pass")).toBe(directive(api, "proxy_pass"));
    expect(directive(jobs, "proxy_http_version")).toBe("1.1");
    expect(directive(jobs, "proxy_request_buffering")).toBe("off");
    expect(directive(jobs, "proxy_buffering")).toBe("off");
    expect(directive(jobs, "proxy_cache")).toBe("off");
    // 0 是不设限；要么不设限，要么盖住一片的上限（缺省 1 MiB，设计 09「配置」）。
    const limit = directive(jobs, "client_max_body_size") ?? "0";
    expect(limit === "0" || bytes(limit) >= 1024 * 1024, `client_max_body_size ${limit}`).toBe(
      true,
    );
    expect(seconds(directive(jobs, "proxy_read_timeout") ?? "0")).toBeGreaterThanOrEqual(600);
    expect(seconds(directive(jobs, "proxy_send_timeout") ?? "0")).toBeGreaterThanOrEqual(600);
    // 这一段比 /api/ 长，模板里两段都在，各收各的。
    expect(text).toContain("location /api/datajobs {");
  });

  it("工程那一段：前缀带尾斜杠、不以 api 起头（没把根上的 /api/ 截走）；X-Nexus-User、X-Nexus-Role 都设了，值不是浏览器送来的那两个变量", async () => {
    const text = await readFile(TEMPLATE, "utf8");
    const project = locationBlock(text, "/<工程子路径>/");
    const prefix = /^\s*location\s+(\S+)\s*\{/mu.exec(project)?.[1] ?? "";
    expect(prefix.endsWith("/")).toBe(true);
    expect(prefix.startsWith("/api")).toBe(false);
    expect(directive(project, "proxy_http_version")).toBe("1.1");
    for (const header of ["X-Nexus-User", "X-Nexus-Role"]) {
      // 这一段里这个头出现且只出现一次，值不是 $http_x_nexus_*（不透传浏览器送来的原值）。
      const lines = project
        .split("\n")
        .filter((line) => new RegExp(`^\\s*proxy_set_header\\s+${header}\\s`, "u").test(line));
      expect(lines, header).toHaveLength(1);
      const value = /^\s*proxy_set_header\s+\S+\s+([^;]+);/u.exec(lines[0] ?? "")?.[1]?.trim();
      expect(value?.toLowerCase(), header).not.toBe(
        `$http_${header.toLowerCase().replaceAll("-", "_")}`,
      );
      expect(value, header).toBeDefined();
    }
  });
});
