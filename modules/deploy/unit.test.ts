import { describe, expect, it } from "vitest";
import type { Declaration } from "./declaration.ts";
import { digestOf, renderUnit } from "./unit.ts";
import { projectDirOf, unitNameOf } from "./remote.ts";

/**
 * 服务单元全文（设计 06b「七步」里「服务单元长什么样」；规格 RL-44）。不碰数据库。
 */

const PROJECT = "0123abcd-1111-2222-3333-444444444444";
const DECLARATION: Declaration = {
  start: "node dist/main.js",
  port: 8080,
  healthPath: "/api/health",
};

describe("renderUnit", () => {
  it("全文钉住：用户级、工作目录指着 current 这个链接、不注入任何环境变量", () => {
    expect(renderUnit({ appRoot: "/srv/apps", projectId: PROJECT, declaration: DECLARATION })).toBe(
      [
        "[Unit]",
        `Description=nexus app ${PROJECT}`,
        "After=network.target",
        "",
        "[Service]",
        `WorkingDirectory=/srv/apps/${PROJECT}/current`,
        "ExecStart=node dist/main.js",
        "Restart=on-failure",
        "",
        "[Install]",
        "WantedBy=default.target",
      ].join("\n"),
    );
  });

  it("不带末尾的换行（UNIT_SCRIPT 拿 $(cat …) 比对，它去掉末尾的换行）；里面没有 Environment", () => {
    const text = renderUnit({ appRoot: "/srv/apps", projectId: PROJECT, declaration: DECLARATION });
    expect(text.endsWith("\n")).toBe(false);
    expect(text).not.toContain("Environment");
  });

  it("启动命令原样进 ExecStart；systemd 的 % 是说明符前缀，命令里的 % 写成 %%", () => {
    const text = renderUnit({
      appRoot: "/srv",
      projectId: PROJECT,
      declaration: { ...DECLARATION, start: "node x.js --tag=100% --home=%h" },
    });
    expect(text.split("\n")[6]).toBe("ExecStart=node x.js --tag=100%% --home=%%h");
  });

  it("应用根目录是 / 时工作目录是 /<工程编号>/current；不合成式的根目录抛", () => {
    expect(projectDirOf("/", PROJECT)).toBe(`/${PROJECT}`);
    expect(() =>
      renderUnit({ appRoot: "srv/apps", projectId: PROJECT, declaration: DECLARATION }),
    ).toThrow("不合成式");
  });
});

describe("unitNameOf", () => {
  it("nexus-app-<工程编号前 8 位>.service：回退和自动回退都不换名", () => {
    expect(unitNameOf(PROJECT)).toBe("nexus-app-0123abcd.service");
    expect(unitNameOf("ABCD-EF01-0000")).toBe("nexus-app-ABCDEF01.service");
  });
});

describe("digestOf", () => {
  it("sha256 的十六进制，64 位；一样的文本一样的散列", () => {
    const a = digestOf("[Unit]\nX");
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(digestOf("[Unit]\nX")).toBe(a);
    expect(digestOf("[Unit]\nY")).not.toBe(a);
  });
});
