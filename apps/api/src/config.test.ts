import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig, parsePublicOrigin } from "./config.ts";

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

  it("合法的清单原样收下：编号、名字、命令，可选的 resume 与 env", () => {
    const raw = JSON.stringify([
      { id: "a", name: "甲", command: ["node", "a.ts"] },
      { id: "b", name: "乙", command: ["b.exe"], resume: false, env: { K: "V" } },
    ]);
    expect(loadConfig({ ASSISTANTS: raw }).ASSISTANTS).toEqual([
      { id: "a", name: "甲", command: ["node", "a.ts"] },
      { id: "b", name: "乙", command: ["b.exe"], resume: false, env: { K: "V" } },
    ]);
  });

  it("不合法的清单启动即失败，并点名是哪一项（表驱动）", () => {
    const cases: Array<[string, string]> = [
      ["不是合法的 JSON", "{不是"],
      ["不是数组", '{"id":"a"}'],
      ["缺 command", JSON.stringify([{ id: "a", name: "甲" }])],
      ["command 是空的", JSON.stringify([{ id: "a", name: "甲", command: [] }])],
      ["缺名字", JSON.stringify([{ id: "a", command: ["x"] }])],
      ["编号是空串", JSON.stringify([{ id: "", name: "甲", command: ["x"] }])],
      ["多一个不认识的键", JSON.stringify([{ id: "a", name: "甲", command: ["x"], yolo: true }])],
    ];
    for (const [label, raw] of cases) {
      expect(() => loadConfig({ ASSISTANTS: raw }), label).toThrow(/ASSISTANTS/);
    }
  });

  it("编号重复启动即失败，重复的编号写在问题清单里", () => {
    const raw = JSON.stringify([
      { id: "a", name: "甲", command: ["x"] },
      { id: "a", name: "乙", command: ["y"] },
    ]);
    expect(() => loadConfig({ ASSISTANTS: raw })).toThrow(/ASSISTANTS.*助手编号重复：a/s);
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
