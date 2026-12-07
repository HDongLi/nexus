import { GitError, type GitRunner } from "@nexus/projects";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_HEALTH_PATH,
  DEPLOY_DECLARATION_FILE,
  PREVIEW_DECLARATION_FILE,
  readHeadCommit,
  readPreviewDeclaration,
  validateDeployFallbackDeclaration,
  validatePreviewDeclaration,
} from "./declaration.ts";

const COMMIT = "a".repeat(40);

function stubGit(files: Record<string, string | Error>): GitRunner {
  return {
    async run(args) {
      if (args.includes("show")) {
        const spec = args[args.length - 1] ?? "";
        const file = spec.split(":").slice(1).join(":");
        const found = files[file];
        if (found === undefined) {
          throw new GitError({
            args,
            exitCode: 128,
            stderr: `fatal: path '${file}' does not exist in '${COMMIT}'`,
            timedOut: false,
            timeoutMs: undefined,
            cause: undefined,
          });
        }
        if (found instanceof Error) throw found;
        return { stdout: found, stderr: "" };
      }
      if (args.includes("log")) {
        const ref = args[args.length - 1] ?? "";
        const found = files[`ref:${ref}`];
        if (found instanceof Error) throw found;
        if (typeof found === "string") return { stdout: found, stderr: "" };
        throw new GitError({
          args,
          exitCode: 128,
          stderr: `fatal: bad revision '${ref}'`,
          timedOut: false,
          timeoutMs: undefined,
          cause: undefined,
        });
      }
      throw new Error(`unexpected git ${args.join(" ")}`);
    },
  };
}

describe("预览声明校验与回落（PR-05）", () => {
  it("合法的 nexus.preview.json 补齐默认 healthPath 并解析全部可选键", () => {
    const minimal = validatePreviewDeclaration(JSON.stringify({ start: "node server.ts" }));
    expect(minimal).toEqual({
      ok: true,
      value: {
        source: "preview",
        start: "node server.ts",
        build: undefined,
        healthPath: DEFAULT_HEALTH_PATH,
        readyTimeoutSeconds: undefined,
      },
    });

    const full = validatePreviewDeclaration(
      JSON.stringify({
        start: "node dist/app.js",
        build: "pnpm build",
        healthPath: "/healthz",
        readyTimeoutSeconds: 45,
      }),
    );
    expect(full).toEqual({
      ok: true,
      value: {
        source: "preview",
        start: "node dist/app.js",
        build: "pnpm build",
        healthPath: "/healthz",
        readyTimeoutSeconds: 45,
      },
    });
  });

  it("拒绝坏 JSON、表外键、空白命令、控制字符/换行、非法 healthPath 与越界超时", () => {
    const invalid: string[] = [
      "{not json",
      "[]",
      JSON.stringify({}),
      JSON.stringify({ start: "   " }),
      JSON.stringify({ start: "node a.js\necho evil" }),
      JSON.stringify({ start: "node a.js\u2028bad" }),
      JSON.stringify({ start: "node a.js\u0000" }),
      JSON.stringify({ start: "node a.js", build: "   " }),
      JSON.stringify({ start: "node a.js", port: 3000 }),
      JSON.stringify({ start: "node a.js", env: { SECRET: "1" } }),
      JSON.stringify({ start: "node a.js", healthPath: "no-leading-slash" }),
      JSON.stringify({ start: "node a.js", healthPath: "/bad path" }),
      JSON.stringify({ start: "node a.js", healthPath: "/bad#hash" }),
      JSON.stringify({ start: "node a.js", readyTimeoutSeconds: 4 }),
      JSON.stringify({ start: "node a.js", readyTimeoutSeconds: 301 }),
      JSON.stringify({ start: "node a.js", readyTimeoutSeconds: 12.5 }),
    ];
    for (const raw of invalid) {
      expect(validatePreviewDeclaration(raw), raw).toEqual({ ok: false });
    }
  });

  it("回落 nexus.deploy.json 接受 RL-26 严格形状并忽略生产 port 与 migrations", () => {
    const valid = validateDeployFallbackDeclaration(
      JSON.stringify({
        start: "node app.ts",
        port: 8080,
        build: "pnpm run build",
        healthPath: "/ping",
        migrations: { dir: "db/migrations", list: "echo list", apply: "echo apply" },
      }),
    );
    expect(valid).toEqual({
      ok: true,
      value: {
        source: "deploy",
        start: "node app.ts",
        build: "pnpm run build",
        healthPath: "/ping",
        readyTimeoutSeconds: undefined,
      },
    });
    expect(
      validateDeployFallbackDeclaration(JSON.stringify({ start: "node app.ts" })),
      "deploy.json 缺少 port 时不合形",
    ).toEqual({ ok: false });
    expect(
      validateDeployFallbackDeclaration(
        JSON.stringify({ start: "node app.ts", port: 8080, extra: 1 }),
      ),
    ).toEqual({ ok: false });
  });

  it("优先读 nexus.preview.json；不存在才回落 nexus.deploy.json；两者皆缺报 missing", async () => {
    const both = stubGit({
      [PREVIEW_DECLARATION_FILE]: JSON.stringify({ start: "node preview.ts" }),
      [DEPLOY_DECLARATION_FILE]: JSON.stringify({ start: "node deploy.ts", port: 9000 }),
    });
    const resBoth = await readPreviewDeclaration(both, "/repo", COMMIT);
    expect(resBoth.ok && resBoth.value.source).toBe("preview");
    expect(resBoth.ok && resBoth.value.start).toBe("node preview.ts");

    const fallbackOnly = stubGit({
      [DEPLOY_DECLARATION_FILE]: JSON.stringify({ start: "node deploy.ts", port: 9000 }),
    });
    const resFallback = await readPreviewDeclaration(fallbackOnly, "/repo", COMMIT);
    expect(resFallback.ok && resFallback.value.source).toBe("deploy");
    expect(resFallback.ok && resFallback.value.start).toBe("node deploy.ts");

    const none = stubGit({});
    expect(await readPreviewDeclaration(none, "/repo", COMMIT)).toEqual({
      ok: false,
      reason: "declaration_missing",
    });

    // nexus.preview.json 存在但格式损坏：必须报 declaration_invalid，不得静默回落 deploy.json
    const brokenPreview = stubGit({
      [PREVIEW_DECLARATION_FILE]: "{broken",
      [DEPLOY_DECLARATION_FILE]: JSON.stringify({ start: "node deploy.ts", port: 9000 }),
    });
    expect(await readPreviewDeclaration(brokenPreview, "/repo", COMMIT)).toEqual({
      ok: false,
      reason: "declaration_invalid",
    });
  });

  it("readHeadCommit 校验 40 位十六进制提交号", async () => {
    const git = stubGit({ "ref:main": `${COMMIT}\n`, "ref:bad": "not-a-sha\n" });
    expect(await readHeadCommit(git, "/repo", "main")).toBe(COMMIT);
    await expect(readHeadCommit(git, "/repo", "bad")).rejects.toThrow();
  });
});
