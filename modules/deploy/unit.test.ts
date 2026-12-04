import { describe, expect, it } from "vitest";
import type { Declaration } from "./declaration.ts";
import { DATA_DIR_NAME, dataRootOf, projectDirOf, unitNameOf } from "./remote.ts";
import { digestOf, renderUnit } from "./unit.ts";

/**
 * 服务单元全文（设计 06b「七步」里「服务单元长什么样」；规格 RL-44）。不碰数据库。
 * 2026-12-04（T-0097，设计 13 裁决 1）有改：单元多一行 `Environment=NEXUS_DATA_ROOT=<数据根目录>`——平台自己的目录，
 * 不是应用的配置（设计 06b「不注入环境变量」那一句的括注已对线）。原先钉「不注入任何环境变量」「里面没有 Environment」
 * 的两条断言随之改成「只有这一行、只有这一个变量」，这是本卡对发布模块两处有改之一，写明在这里。
 */

const PROJECT = "0123abcd-1111-2222-3333-444444444444";
const DECLARATION: Declaration = {
  start: "node dist/main.js",
  port: 8080,
  healthPath: "/api/health",
};

describe("renderUnit", () => {
  it("全文钉住：用户级、工作目录指着 current 这个链接、只多一个环境变量 NEXUS_DATA_ROOT 指向数据根目录", () => {
    expect(renderUnit({ appRoot: "/srv/apps", projectId: PROJECT, declaration: DECLARATION })).toBe(
      [
        "[Unit]",
        `Description=nexus app ${PROJECT}`,
        "After=network.target",
        "",
        "[Service]",
        `WorkingDirectory=/srv/apps/${PROJECT}/current`,
        `Environment=NEXUS_DATA_ROOT=/srv/apps/${PROJECT}/${DATA_DIR_NAME}`,
        "ExecStart=node dist/main.js",
        "Restart=on-failure",
        "",
        "[Install]",
        "WantedBy=default.target",
      ].join("\n"),
    );
  });

  it("不带末尾的换行（UNIT_SCRIPT 拿 $(cat …) 比对，它去掉末尾的换行）；Environment= 恰好一行，只有 NEXUS_DATA_ROOT 这一个变量", () => {
    const text = renderUnit({ appRoot: "/srv/apps", projectId: PROJECT, declaration: DECLARATION });
    expect(text.endsWith("\n")).toBe(false);
    const environment = text.split("\n").filter((line) => line.startsWith("Environment="));
    expect(environment).toEqual([`Environment=NEXUS_DATA_ROOT=/srv/apps/${PROJECT}/data`]);
  });

  it("数据根目录那一行的值和取码一步建的是同一个目录（都从 dataRootOf 来），在发布目录之外", () => {
    const text = renderUnit({ appRoot: "/srv", projectId: PROJECT, declaration: DECLARATION });
    expect(text).toContain(`Environment=NEXUS_DATA_ROOT=${dataRootOf("/srv", PROJECT)}`);
    expect(dataRootOf("/srv", PROJECT)).toBe(`/srv/${PROJECT}/data`);
    expect(dataRootOf("/", PROJECT)).toBe(`/${PROJECT}/data`);
  });

  it("启动命令原样进 ExecStart；systemd 的 % 是说明符前缀，命令里的 % 写成 %%", () => {
    const text = renderUnit({
      appRoot: "/srv",
      projectId: PROJECT,
      declaration: { ...DECLARATION, start: "node x.js --tag=100% --home=%h" },
    });
    expect(text.split("\n")[7]).toBe("ExecStart=node x.js --tag=100%% --home=%%h");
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
