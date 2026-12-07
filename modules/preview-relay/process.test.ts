import { describe, expect, it } from "vitest";
import { buildPreviewEnv, redactLogText } from "./process.ts";

describe("预览进程环境变量白名单与日志路径脱敏（PR-04、PR-10）", () => {
  it("buildPreviewEnv 仅透传最小 OS 白名单与 5 项预览变量，绝不泄露平台密钥", () => {
    const env = buildPreviewEnv({
      port: 19120,
      slug: "demo",
      dataRoot: "/srv/previews/proj-1/data",
      platformEnv: {
        PATH: "/usr/bin",
        HOME: "/home/runner",
        DATABASE_URL: "postgres://secret-db",
        OIDC_CLIENT_SECRET: "top-secret-oidc",
        INSPECTION_MODEL_CREDENTIAL: "top-secret-model",
        NEXUS_SECRET_TEST: "must-not-leak",
      },
    });
    expect(env.PATH).toBe("/usr/bin");
    expect(env.HOME).toBe("/home/runner");
    expect(env.NODE_ENV).toBe("development");
    expect(env.PORT).toBe("19120");
    expect(env.HOST).toBe("127.0.0.1");
    expect(env.NEXUS_PREVIEW_PORT).toBe("19120");
    expect(env.NEXUS_PREVIEW_BASE_PATH).toBe("/preview/demo");
    expect(env.NEXUS_DATA_ROOT).toBe("/srv/previews/proj-1/data");

    expect(env.DATABASE_URL).toBeUndefined();
    expect(env.OIDC_CLIENT_SECRET).toBeUndefined();
    expect(env.INSPECTION_MODEL_CREDENTIAL).toBeUndefined();
    expect(env.NEXUS_SECRET_TEST).toBeUndefined();
  });

  it("redactLogText 对平台配置根路径及其斜杠/转义形态全部脱敏替换", () => {
    const text = [
      "boot at /srv/sentinel-data/previews/p1/runs/r1",
      "repo /srv/sentinel-projects/p1.git",
      "dir /srv/sentinel-data/other",
    ].join("\n");
    const redacted = redactLogText(text, [
      "/srv/sentinel-data/previews",
      "/srv/sentinel-projects",
      "/srv/sentinel-data",
    ]);
    expect(redacted).not.toContain("/srv/sentinel-data");
    expect(redacted).not.toContain("/srv/sentinel-projects");
    expect(redacted).toContain("<redacted-path>/p1/runs/r1");
    expect(redacted).toContain("<redacted-path>/p1.git");
  });
});
