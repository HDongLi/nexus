import { describe, expect, it } from "vitest";
import {
  DISCARD_SCRIPT,
  FETCH_SCRIPT,
  PRUNE_SCRIPT,
  READLINK_SCRIPT,
  RESTART_SCRIPT,
  SCRIPTS,
  STATUS_SCRIPT,
  SWITCH_SCRIPT,
  UNIT_SCRIPT,
  projectDirOf,
  remoteCommand,
  remotePaths,
  scriptOf,
} from "./remote.ts";
import type { ScriptName } from "./remote.ts";

/**
 * 十一支脚本常量的静态断言（设计 06b「远端命令的形状」；规格 RL-43、RL-49、RL-61）：不碰数据库、不起进程。
 * 钉的是「平台在服务器上到底做什么」：rm -rf 只在收尾和丢弃两支、没有 sudo、参数只经 "$n"、没有表里没说的写操作。
 */

const NAMES = Object.keys(SCRIPTS) as ScriptName[];

/** 脚本里每一处「$数字」都必须落在双引号里：参数只经 "$n"，不拼进源码的语法位。 */
function unquotedParams(script: string): string[] {
  const bad: string[] = [];
  let single = false;
  let double = false;
  for (let i = 0; i < script.length; i += 1) {
    const char = script[i] as string;
    if (single) {
      if (char === "'") single = false;
    } else if (double) {
      if (char === '"') double = false;
    } else if (char === "\\") {
      i += 1;
    } else if (char === "'") {
      single = true;
    } else if (char === '"') {
      double = true;
    } else if (char === "$" && /[0-9]/.test(script[i + 1] ?? "")) {
      bad.push(script.slice(i, i + 2));
    }
  }
  return bad;
}

/** 一条命令（或一个写动作）只许出现在哪几支里。 */
const WRITE_OPERATIONS: ReadonlyArray<readonly [string, readonly ScriptName[]]> = [
  ["rm -rf", ["discard", "prune"]],
  // 切换那支 2026-12-01 多一句 rm -f（删残留的 current.next，审查 06b 的观察）。
  ["rm ", ["fetch", "discard", "prune", "switch"]],
  ["mkdir", ["mkdir", "fetch", "unit"]],
  ["ln ", ["switch"]],
  ["mv ", ["switch", "unit"]],
  ["tar ", ["fetch"]],
  ["sha256sum", ["fetch"]],
  ["systemctl --user daemon-reload", ["unit"]],
  ["systemctl --user enable", ["unit"]],
  ["systemctl --user restart", ["restart"]],
  ["systemctl --user is-active", ["status"]],
  ["systemctl --user is-enabled", ["status"]],
  ["cd ", ["step", "prune"]],
  // 重定向进一个路径（>"$dir/…）；>&3 和 >/dev/null 不算写文件。
  ['>"$', ["unit"]],
  ["exec ", ["step", "status", "health"]],
  ["sleep", ["health"]],
];

describe("十一支脚本常量", () => {
  it("恰好十一支，都不是空的，彼此不同", () => {
    expect(NAMES.sort()).toEqual([
      "discard",
      "fetch",
      "health",
      "mkdir",
      "prune",
      "readlink",
      "restart",
      "status",
      "step",
      "switch",
      "unit",
    ]);
    for (const name of NAMES) expect(SCRIPTS[name].trim().length, name).toBeGreaterThan(0);
    expect(new Set(NAMES.map((name) => SCRIPTS[name])).size).toBe(11);
  });

  it('参数只经 "$n"：没有一处 $数字 落在引号外面', () => {
    for (const name of NAMES) {
      expect(
        unquotedParams(SCRIPTS[name]),
        `${name}: ${unquotedParams(SCRIPTS[name]).join(" ")}`,
      ).toEqual([]);
    }
  });

  it("没有 sudo：全程零提权（裁决第 2 题）", () => {
    for (const name of NAMES) expect(SCRIPTS[name], name).not.toMatch(/sudo|su -|run0/);
  });

  it("写操作只在表里说到的那几支里出现", () => {
    for (const [needle, allowed] of WRITE_OPERATIONS) {
      for (const name of NAMES) {
        const has = SCRIPTS[name].includes(needle);
        expect(has, `${name} 里有「${needle}」，只许出现在 ${allowed.join("、")}`).toBe(
          allowed.includes(name),
        );
      }
    }
  });

  it("碰「当前」的只有切换那一步的最后一次改名：先删残留的 current.next（审查 06b 的观察，2026-12-01），ln 建的是 current.next，mv -T 一次改名", () => {
    expect(SWITCH_SCRIPT).toBe(
      'set -e\nrm -f -- "$1/current.next"\nln -s -- "$2" "$1/current.next"\nmv -T -- "$1/current.next" "$1/current"',
    );
    // 删残留排在建链接之前；删的和建的都是 current.next，碰不到 current 这个名字本身。
    const lines = SWITCH_SCRIPT.split("\n");
    expect(lines.findIndex((line) => line.startsWith("rm -f --"))).toBeLessThan(
      lines.findIndex((line) => line.startsWith("ln -s --")),
    );
    // 落在 current 这个名字本身上的操作数，切换那支里只有 mv 的目标这一处（ln 建的是 current.next）。
    const onCurrent = SWITCH_SCRIPT.split("\n").filter((line) => line.includes('"$1/current"'));
    expect(onCurrent).toEqual(['mv -T -- "$1/current.next" "$1/current"']);
    // 别的脚本碰「当前」这个路径的只有只读的 readlink（变量名 current 不算路径）。
    for (const name of NAMES) {
      if (name === "switch") continue;
      for (const line of SCRIPTS[name].split("\n")) {
        if (/\/current("|\s|$)/.test(line)) expect(line, `${name}: ${line}`).toContain("readlink");
      }
    }
  });

  it("收尾和丢弃才删目录；取码只删中转包那一个文件", () => {
    expect(DISCARD_SCRIPT).toBe('rm -rf -- "$1"\nrm -f -- "$1.incoming"');
    expect(PRUNE_SCRIPT).toContain('rm -rf -- "$d"');
    expect(FETCH_SCRIPT).toContain('rm -f -- "$2"');
    expect(FETCH_SCRIPT).not.toContain("rm -r");
  });

  it("收尾留的是「当前」和平台点名的那一个（审查 D-03，2026-12-01）：两个参数，不再按修改时间挑最新的另一个；只删目录和 .incoming", () => {
    // 点名的那一个按相对目标给（releases/<编号>），和「当前」读到的是同一种写法，比之前都取 basename。
    expect(PRUNE_SCRIPT).toContain('current=$(readlink -- "$1/current") || current=');
    expect(PRUNE_SCRIPT).toContain('previous=$(basename -- "$2")');
    expect(PRUNE_SCRIPT).toContain('keep=" $current $previous "');
    // 原先那句「按修改时间取最新的另一个」不在了——半成品可能比上一次发成的那一版新。
    expect(PRUNE_SCRIPT).not.toContain("ls -1t");
    // 不是目录的只删 .incoming（剩下的中转包）；别的文件不是平台放的，不动。
    expect(PRUNE_SCRIPT).toContain('case "$d" in *.incoming) ;; *) continue ;; esac');
    // 真跑的样子在 apps/api 的 deploy-real-dirs 集成测试里。
  });

  it("取码：先核对散列再解开、确认声明在、才删中转包", () => {
    const lines = FETCH_SCRIPT.split("\n");
    const at = (needle: string): number => lines.findIndex((line) => line.includes(needle));
    expect(at("sha256sum -c -")).toBeLessThan(at("tar -xf"));
    expect(at("tar -xf")).toBeLessThan(at("nexus.deploy.json"));
    expect(at("nexus.deploy.json")).toBeLessThan(at('rm -f -- "$2"'));
    expect(FETCH_SCRIPT.startsWith("set -e")).toBe(true);
  });

  it('执行声明命令的那一支：命令是数据，经 "$2" 交给 sh -c，不拼进源码', () => {
    expect(SCRIPTS.step).toBe('cd -- "$1" && exec sh -c "$2"');
  });

  it("单元那支：一模一样就不动（回 unchanged），不同才换、reload、enable（回 written）；不读别人写的环境", () => {
    expect(UNIT_SCRIPT).toContain("echo unchanged; exit 0");
    expect(UNIT_SCRIPT.split("\n").at(-1)).toBe("echo written");
    expect(UNIT_SCRIPT).toContain('"$HOME/.config/systemd/user"');
    expect(UNIT_SCRIPT).not.toContain("Environment");
  });

  it("三条 systemctl 的前面都导出 XDG_RUNTIME_DIR（ssh 的非交互会话里没有它）", () => {
    for (const name of ["unit", "restart", "status"] as const) {
      const lines = SCRIPTS[name].split("\n");
      const xdg = lines.findIndex((line) =>
        line.startsWith('export XDG_RUNTIME_DIR="/run/user/$(id -u)"'),
      );
      const first = lines.findIndex((line) => line.includes("systemctl --user"));
      expect(xdg, name).toBeGreaterThanOrEqual(0);
      expect(xdg, name).toBeLessThan(first);
    }
    expect(RESTART_SCRIPT).toContain('systemctl --user restart -- "$1"');
  });

  it("探测和健康检查：每 2 秒探一次、到 58 秒还不回就非零退出；三级回退 curl、wget、bash 的 /dev/tcp", () => {
    for (const name of ["status", "health"] as const) {
      expect(SCRIPTS[name], name).toContain("command -v curl");
      expect(SCRIPTS[name], name).toContain("command -v wget");
      expect(SCRIPTS[name], name).toContain("/dev/tcp/127.0.0.1/");
      expect(SCRIPTS[name], name).toContain('"version"');
    }
    expect(STATUS_SCRIPT).toContain("is-active");
    expect(STATUS_SCRIPT).toContain("is-enabled");
    expect(SCRIPTS.health).toContain("sleep 2");
    expect(SCRIPTS.health).toContain("-ge 58");
    expect(SCRIPTS.health).not.toContain("systemctl");
  });

  it("探测的输出：正文在前、状态码在最后一行，读的人取最后一行（2026-11-30 真机实弹：curl 的 -w 接在正文后面，取第一行拿到的是正文）", () => {
    for (const name of ["status", "health"] as const) {
      expect(SCRIPTS[name], name).toContain("code=$(printf '%s\\n' \"$out\" | tail -n 1)");
      expect(SCRIPTS[name], name).toContain("| sed '$d' | nexus_version");
      // nexus_version 自己那句「正文里取第一个 version」照旧用 head，这里只禁「拿整个输出取第一行当状态码」。
      expect(SCRIPTS[name], name).not.toContain('"$out" | head -n 1');
      expect(SCRIPTS[name], name).not.toContain('"$out" | tail -n +2');
    }
    // 第三级回退（bash 的 /dev/tcp）也照这个次序：先正文，末尾一行状态码；连不上也是「000」收尾。
    const probe = SCRIPTS.health.slice(0, SCRIPTS.health.indexOf("start=$(date +%s)"));
    expect(probe.lastIndexOf("printf '%s\\n' \"$code\"")).toBeGreaterThan(
      probe.indexOf("sed '1,/^[[:space:]]*$/d'"),
    );
  });

  it("启动对账那一条只读：只读「当前」指向哪", () => {
    expect(READLINK_SCRIPT).toBe('readlink -- "$1/current"');
    expect(READLINK_SCRIPT.split("\n").length).toBe(1);
  });
});

describe("命令的拼法", () => {
  it("每条命令是 [sh 或 bash, -c, 常量脚本, nexus-deploy, 参数…]；探健康的两支用 bash", () => {
    expect(remoteCommand(SCRIPTS.mkdir, "/srv/x")).toEqual([
      "sh",
      "-c",
      SCRIPTS.mkdir,
      "nexus-deploy",
      "/srv/x",
    ]);
    expect(remoteCommand(SCRIPTS.step, "/d", "npm run build")).toEqual([
      "sh",
      "-c",
      SCRIPTS.step,
      "nexus-deploy",
      "/d",
      "npm run build",
    ]);
    expect(remoteCommand(SCRIPTS.health, "8080", "/api/health")[0]).toBe("bash");
    expect(remoteCommand(SCRIPTS.status, "u", "1", "/h")[0]).toBe("bash");
    expect(remoteCommand(SCRIPTS.readlink, "/d")[0]).toBe("sh");
  });

  it("scriptOf 按脚本原文认：是本模块的脚本回名字，别的命令回 undefined", () => {
    expect(scriptOf(remoteCommand(SCRIPTS.switch, "/d", "releases/x"))).toBe("switch");
    expect(scriptOf(remoteCommand(SCRIPTS.unit, "n"))).toBe("unit");
    expect(scriptOf(remoteCommand(SCRIPTS.mkdir, "/d"))).toBe("mkdir");
    expect(scriptOf(["true"])).toBeUndefined();
    expect(scriptOf(["sh", "-c", "echo hi", "nexus-deploy"])).toBeUndefined();
    expect(scriptOf(["sh", "-c", SCRIPTS.mkdir])).toBeUndefined();
    expect(scriptOf(["sh", "-c", `${SCRIPTS.mkdir} `, "nexus-deploy"])).toBeUndefined();
  });
});

describe("远端路径只由三样拼成", () => {
  const P = "0123abcd-1111-2222-3333-444444444444";
  const R = "87654321-8888-7777-6666-555555555555";

  it("发布目录、数据根目录、中转包、「当前」、服务单元的位置", () => {
    expect(remotePaths("/srv/apps", P, R)).toEqual({
      projectDir: `/srv/apps/${P}`,
      // 2026-12-04 T-0097（设计 13）：多一项数据根目录，和 releases 并列的一层，发布目录之外。
      dataRoot: `/srv/apps/${P}/data`,
      releaseDir: `/srv/apps/${P}/releases/${R}`,
      incomingPath: `/srv/apps/${P}/releases/${R}.incoming`,
      currentLink: `/srv/apps/${P}/current`,
      currentTarget: `releases/${R}`,
      unitFile: "$HOME/.config/systemd/user/nexus-app-0123abcd.service",
      unitName: "nexus-app-0123abcd.service",
    });
    expect(remotePaths("/", P, R).projectDir).toBe(`/${P}`);
  });

  it.each([
    ["应用根目录不以 / 开头", "srv/apps", P, R],
    ["应用根目录带 ..", "/srv/../etc", P, R],
    ["应用根目录带空格", "/srv/my apps", P, R],
    ["应用根目录带单引号", "/srv/'x", P, R],
    ["工程编号不是编号", "/srv/apps", "abc; rm -rf /", R],
    ["发布编号不是编号", "/srv/apps", P, "$(id)"],
  ])("%s → 抛，不拼", (_label, appRoot, projectId, releaseId) => {
    expect(() => remotePaths(appRoot, projectId, releaseId)).toThrow("不合成式");
  });

  it("工程目录的拼法自己再判一遍：根目录或工程编号不合成式就抛", () => {
    expect(projectDirOf("/srv/apps", P)).toBe(`/srv/apps/${P}`);
    expect(() => projectDirOf("srv/apps", P)).toThrow("应用根目录不合成式");
    expect(() => projectDirOf("/srv/apps", "abc; rm -rf /")).toThrow("工程编号不合成式");
  });
});
