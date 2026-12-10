import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  assistantsSeedProblem,
  defaultProjectDocsRoot,
  gitLimitsOf,
  loadConfig,
  openhandsConfigOf,
  parsePublicOrigin,
} from "./config.ts";

describe("工程仓库的根目录（规格 P-23）", () => {
  it("不配就是 <DATA_DIR>/projects；数据目录挪了它跟着挪", () => {
    expect(loadConfig({}).PROJECTS_ROOT).toBe(join(".data", "projects"));
    expect(loadConfig({ DATA_DIR: "/srv/nexus" }).PROJECTS_ROOT).toBe(
      join("/srv/nexus", "projects"),
    );
  });

  it("配了就用配的，不看数据目录", () => {
    expect(loadConfig({ PROJECTS_ROOT: "/srv/repos" }).PROJECTS_ROOT).toBe("/srv/repos");
    expect(loadConfig({ PROJECTS_ROOT: "/srv/repos", DATA_DIR: "/elsewhere" }).PROJECTS_ROOT).toBe(
      "/srv/repos",
    );
  });

  it("留空算配错：启动即失败，并点名是哪一项", () => {
    expect(() => loadConfig({ PROJECTS_ROOT: "" })).toThrow(/PROJECTS_ROOT/);
  });
});

describe("工程文档的总目录（规格 PD-06，2026-12-03 T-0091）", () => {
  it("不配就是 <DATA_DIR>/project-docs；数据目录挪了它跟着挪", () => {
    expect(defaultProjectDocsRoot("/srv/nexus")).toBe(join("/srv/nexus", "project-docs"));
    expect(loadConfig({}).PROJECT_DOCS_ROOT).toBe(join(".data", "project-docs"));
    expect(loadConfig({ DATA_DIR: "/srv/nexus" }).PROJECT_DOCS_ROOT).toBe(
      join("/srv/nexus", "project-docs"),
    );
  });

  it("配了就用配的，不看数据目录；留空算配错，启动即失败并点名是哪一项", () => {
    expect(loadConfig({ PROJECT_DOCS_ROOT: "/srv/docs" }).PROJECT_DOCS_ROOT).toBe("/srv/docs");
    expect(
      loadConfig({ PROJECT_DOCS_ROOT: "/srv/docs", DATA_DIR: "/elsewhere" }).PROJECT_DOCS_ROOT,
    ).toBe("/srv/docs");
    expect(() => loadConfig({ PROJECT_DOCS_ROOT: "" })).toThrow(/PROJECT_DOCS_ROOT/);
  });
});

describe("数据工单暂存盘的根目录（数据工单规格 DJ-57；设计 09「配置」，2026-12-03 T-0089）", () => {
  it("不配就是 <DATA_DIR>/data-jobs；数据目录挪了它跟着挪", () => {
    expect(loadConfig({}).DATA_JOBS_ROOT).toBe(join(".data", "data-jobs"));
    expect(loadConfig({ DATA_DIR: "/srv/nexus" }).DATA_JOBS_ROOT).toBe(
      join("/srv/nexus", "data-jobs"),
    );
  });

  it("配了就用配的，不看数据目录；留空算配错：启动即失败，并点名是哪一项", () => {
    expect(loadConfig({ DATA_JOBS_ROOT: "/srv/staging/data-jobs" }).DATA_JOBS_ROOT).toBe(
      "/srv/staging/data-jobs",
    );
    expect(
      loadConfig({ DATA_JOBS_ROOT: "/srv/staging/data-jobs", DATA_DIR: "/elsewhere" })
        .DATA_JOBS_ROOT,
    ).toBe("/srv/staging/data-jobs");
    expect(() => loadConfig({ DATA_JOBS_ROOT: "" })).toThrow(/DATA_JOBS_ROOT/);
  });
});

describe("口令最短长度（规格 I-32）", () => {
  it("缺省是 8", () => {
    expect(loadConfig({}).PASSWORD_MIN_LENGTH).toBe(8);
  });

  it("取值 1 到 128 都收", () => {
    for (const [value, expected] of [
      ["1", 1],
      ["12", 12],
      ["128", 128],
    ] as const) {
      expect(loadConfig({ PASSWORD_MIN_LENGTH: value }).PASSWORD_MIN_LENGTH, value).toBe(expected);
    }
  });

  it("越界、不是整数、不是数字：启动即失败，并点名是哪一项", () => {
    for (const value of ["0", "129", "-1", "8.5", "abc", ""]) {
      expect(() => loadConfig({ PASSWORD_MIN_LENGTH: value }), value).toThrow(
        /PASSWORD_MIN_LENGTH/,
      );
    }
  });
});

describe("对外地址（规格 I-38）", () => {
  it("不配就是没配；留空也按没配算", () => {
    expect(parsePublicOrigin(undefined)).toBeUndefined();
    expect(loadConfig({}).PUBLIC_ORIGIN).toBeUndefined();
    expect(loadConfig({ PUBLIC_ORIGIN: "" }).PUBLIC_ORIGIN).toBeUndefined();
    expect(loadConfig({ PUBLIC_ORIGIN: "  " }).PUBLIC_ORIGIN).toBeUndefined();
  });

  it("合法的收下，回规范形式", () => {
    const cases: [string, string][] = [
      ["https://nexus.example.com", "https://nexus.example.com"],
      ["http://127.0.0.1:8443", "http://127.0.0.1:8443"],
      ["https://nexus.example.com/", "https://nexus.example.com"],
      ["https://Nexus.Example.COM:443", "https://nexus.example.com"],
      ["http://example.com:80", "http://example.com"],
      ["  https://nexus.example.com  ", "https://nexus.example.com"],
    ];
    for (const [value, expected] of cases) {
      expect(parsePublicOrigin(value), value).toBe(expected);
    }
  });

  it("不是 http 或 https 的地址、带路径、带查询串、带账号：都算不合法", () => {
    const invalid = [
      "nexus.example.com",
      "ftp://nexus.example.com",
      "file:///etc/passwd",
      "https://nexus.example.com/app",
      "https://nexus.example.com/app?x=1",
      "https://nexus.example.com?x=1",
      "https://nexus.example.com#top",
      "https://user:secret@nexus.example.com",
      "https://",
      "not a url",
      "//nexus.example.com",
    ];
    for (const value of invalid) {
      expect(() => parsePublicOrigin(value), value).toThrow();
      expect(() => loadConfig({ PUBLIC_ORIGIN: value }), value).toThrow(
        /环境变量不合法：\nPUBLIC_ORIGIN: /,
      );
    }
  });
});

describe("助手清单与配额的缺省（规格 A-07、A-24、A-45；2026-11-29 补，审查 D-04）", () => {
  it("不配：清单是空的，聊天位 3、沙盒 2；配了就照配的来", () => {
    const empty = loadConfig({});
    expect(empty.ASSISTANTS).toEqual([]);
    expect(empty.CHAT_QUOTA).toBe(3);
    expect(empty.SANDBOX_QUOTA).toBe(2);
    const given = loadConfig({ CHAT_QUOTA: "7", SANDBOX_QUOTA: "0" });
    expect(given.CHAT_QUOTA).toBe(7);
    expect(given.SANDBOX_QUOTA).toBe(0);
  });

  it("合法的清单原样收下：编号、名字、命令，可选的 resume 与 env；多写的键也原样带着（灌种子时逐条过规则）", () => {
    const raw = JSON.stringify([
      { id: "a", name: "甲", command: ["node", "a.ts"] },
      { id: "b", name: "乙", command: ["b.exe"], resume: false, env: { K: "V" } },
    ]);
    expect(loadConfig({ ASSISTANTS: raw }).ASSISTANTS).toEqual([
      { id: "a", name: "甲", command: ["node", "a.ts"] },
      { id: "b", name: "乙", command: ["b.exe"], resume: false, env: { K: "V" } },
    ]);
  });

  it("2026-12-02 T-0067 起只认「是合法的 JSON 数组」：不是 JSON、不是数组都不抛，当空（设计 04b 待裁点 9）", () => {
    for (const raw of ["{不是", "", '{"id":"a"}', "null", '"x"', "42"]) {
      const config = loadConfig({ ASSISTANTS: raw });
      expect(config.ASSISTANTS, JSON.stringify(raw)).toEqual([]);
    }
    // 数组里的每一项不在这里校验：缺 command、空 command、编号重复都原样带着，灌种子时逐条跳过。
    const rough = JSON.stringify([
      { id: "a", name: "甲" },
      { id: "a", name: "乙", command: ["y"] },
    ]);
    expect(loadConfig({ ASSISTANTS: rough }).ASSISTANTS).toEqual([
      { id: "a", name: "甲" },
      { id: "a", name: "乙", command: ["y"] },
    ]);
  });

  it("给日志的那句话：不是 JSON、不是数组各一句；空串、[]、合法的都回 undefined", () => {
    expect(assistantsSeedProblem("{不是")).toContain("不是合法的 JSON");
    expect(assistantsSeedProblem('{"id":"a"}')).toContain("不是 JSON 数组");
    for (const raw of [undefined, "", "[]", "  [ ]  ", '[{"id":"a"}]']) {
      expect(assistantsSeedProblem(raw), String(raw)).toBeUndefined();
    }
  });

  it("配额越界、不是整数、不是数字：启动即失败并点名是哪一项", () => {
    for (const key of ["CHAT_QUOTA", "SANDBOX_QUOTA"]) {
      // 空串经 Number 强转是 0、落在 0..1000 里是合法的，不在失败清单里。
      for (const value of ["-1", "1001", "2.5", "abc"]) {
        expect(() => loadConfig({ [key]: value }), `${key}=${value}`).toThrow(new RegExp(key));
      }
    }
  });
});

describe("部署钥匙与执行器（规格 RL-14；设计 06a「配置」，2026-11-30 T-0049）", () => {
  it("不配：没有部署钥匙，执行器是真实实现 ssh；配了就照配的来", () => {
    const config = loadConfig({});
    expect(config.DEPLOY_KEY_FILE).toBeUndefined();
    expect(config.SERVERS_EXECUTOR).toBe("ssh");
    expect(loadConfig({ SERVERS_EXECUTOR: "fake" }).SERVERS_EXECUTOR).toBe("fake");
    expect(loadConfig({ DEPLOY_KEY_FILE: "/keys/deploy" }).DEPLOY_KEY_FILE).toBe("/keys/deploy");
  });

  it("钥匙的位置留空、只剩空白都按没配（同 PUBLIC_ORIGIN）；别的执行器名字启动即失败，并点名是哪一项", () => {
    for (const value of ["", "   "]) {
      expect(
        loadConfig({ DEPLOY_KEY_FILE: value }).DEPLOY_KEY_FILE,
        JSON.stringify(value),
      ).toBeUndefined();
    }
    for (const value of ["", "Fake", "ssh2", "local"]) {
      expect(() => loadConfig({ SERVERS_EXECUTOR: value }), value).toThrow(/SERVERS_EXECUTOR/);
    }
  });

  it("生产环境取 fake 起不来，话里点名两项；生产和别处取 ssh、开发与测试取 fake 都可以", () => {
    expect(() => loadConfig({ NODE_ENV: "production", SERVERS_EXECUTOR: "fake" })).toThrow(
      /环境变量不合法：\nSERVERS_EXECUTOR: [^\n]*production[^\n]*fake/,
    );
    expect(loadConfig({ NODE_ENV: "production" }).SERVERS_EXECUTOR).toBe("ssh");
    for (const env of ["development", "test"]) {
      expect(loadConfig({ NODE_ENV: env, SERVERS_EXECUTOR: "fake" }).SERVERS_EXECUTOR).toBe("fake");
    }
  });
});

describe("Git 端点的两个上限（规格 GA-19；设计 07「配置」，2026-12-02 T-0074）", () => {
  it("缺省 512 MiB 和 600 秒；配了就照配的来", () => {
    const config = loadConfig({});
    expect(config.GIT_MAX_BODY_MIB).toBe(512);
    expect(config.GIT_TIMEOUT_SECONDS).toBe(600);
    const given = loadConfig({ GIT_MAX_BODY_MIB: "1", GIT_TIMEOUT_SECONDS: "2" });
    expect(given.GIT_MAX_BODY_MIB).toBe(1);
    expect(given.GIT_TIMEOUT_SECONDS).toBe(2);
    // 换算成工程模块的两个上限：字节和毫秒
    expect(gitLimitsOf(config)).toEqual({ maxBodyBytes: 512 * 1024 * 1024, timeoutMs: 600_000 });
    expect(gitLimitsOf(given)).toEqual({ maxBodyBytes: 1024 * 1024, timeoutMs: 2_000 });
  });

  it("取值范围 1 到 65536 MiB、1 到 3600 秒；越界、不是整数、不是数字：启动即失败，并点名是哪一项", () => {
    for (const value of ["1", "65536"]) {
      expect(loadConfig({ GIT_MAX_BODY_MIB: value }).GIT_MAX_BODY_MIB, value).toBe(Number(value));
    }
    for (const value of ["1", "3600"]) {
      expect(loadConfig({ GIT_TIMEOUT_SECONDS: value }).GIT_TIMEOUT_SECONDS, value).toBe(
        Number(value),
      );
    }
    for (const value of ["0", "65537", "1.5", "abc"]) {
      expect(() => loadConfig({ GIT_MAX_BODY_MIB: value }), value).toThrow(/GIT_MAX_BODY_MIB/);
    }
    for (const value of ["0", "3601", "2.5", "abc"]) {
      expect(() => loadConfig({ GIT_TIMEOUT_SECONDS: value }), value).toThrow(
        /GIT_TIMEOUT_SECONDS/,
      );
    }
  });
});

describe("模型层的凭据（规格 IN-10，2026-12-03 T-0095）", () => {
  it("不配就是没配；留空、只剩空白都按没配算；配了原样交出去（不 trim 值本身）", () => {
    expect(loadConfig({}).INSPECTION_MODEL_CREDENTIAL).toBeUndefined();
    expect(
      loadConfig({ INSPECTION_MODEL_CREDENTIAL: "" }).INSPECTION_MODEL_CREDENTIAL,
    ).toBeUndefined();
    expect(
      loadConfig({ INSPECTION_MODEL_CREDENTIAL: "   " }).INSPECTION_MODEL_CREDENTIAL,
    ).toBeUndefined();
    expect(
      loadConfig({ INSPECTION_MODEL_CREDENTIAL: " zq-not-a-real-credential " })
        .INSPECTION_MODEL_CREDENTIAL,
    ).toBe(" zq-not-a-real-credential ");
  });
});

describe("常驻 OpenHands 回环服务配置（设计 1A §1.1，2026-12-10 T-0113）", () => {
  it("缺省或留空按未配；超时缺省 15000ms 与 1500ms", () => {
    const def = loadConfig({});
    expect(openhandsConfigOf(def)).toEqual({
      serverUrl: undefined,
      apiKey: undefined,
      requestTimeoutMs: 15_000,
      healthTimeoutMs: 1_500,
    });
    expect(
      loadConfig({ NEXUS_OPENHANDS_SERVER_URL: "  ", NEXUS_OPENHANDS_API_KEY: "  " })
        .NEXUS_OPENHANDS_SERVER_URL,
    ).toBeUndefined();
  });

  it("仅允许本机回环（127.0.0.1 / ::1 / [::1] / localhost），禁非回环、账密、查询串与片段", () => {
    for (const [raw, normalized] of [
      ["http://127.0.0.1:18123/", "http://127.0.0.1:18123"],
      ["http://[::1]:18123", "http://[::1]:18123"],
      ["https://localhost:18443/sub/", "https://localhost:18443/sub"],
    ] as const) {
      expect(loadConfig({ NEXUS_OPENHANDS_SERVER_URL: raw }).NEXUS_OPENHANDS_SERVER_URL, raw).toBe(
        normalized,
      );
    }
    for (const bad of [
      "http://192.168.1.10:8000",
      "http://0.0.0.0:8000",
      "https://openhands.example.com",
      "ws://127.0.0.1:8000",
      "http://user:pw@127.0.0.1:8000",
      "http://127.0.0.1:8000?token=abc",
      "http://127.0.0.1:8000#frag",
      "not-a-url",
    ]) {
      expect(() => loadConfig({ NEXUS_OPENHANDS_SERVER_URL: bad }), bad).toThrow(
        /NEXUS_OPENHANDS_SERVER_URL/,
      );
    }
    expect(() => loadConfig({ NEXUS_OPENHANDS_REQUEST_TIMEOUT_MS: "500" })).toThrow(
      /NEXUS_OPENHANDS_REQUEST_TIMEOUT_MS/,
    );
    expect(() => loadConfig({ NEXUS_OPENHANDS_HEALTH_TIMEOUT_MS: "100" })).toThrow(
      /NEXUS_OPENHANDS_HEALTH_TIMEOUT_MS/,
    );
  });
});
