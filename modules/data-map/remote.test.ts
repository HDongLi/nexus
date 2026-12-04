import { describe, expect, it } from "vitest";
import {
  AUDIT_CAP_MULTIPLIER,
  AUDIT_SCRIPT,
  AUDIT_WHITELIST,
  LIST_SEPARATOR,
  MEASURE_SCRIPT,
  dataRootOf,
  remoteCommand,
  scriptOf,
} from "./remote.ts";

/**
 * 两支脚本常量的静态断言（设计 13「验证」的单元那一层；规格 DM-07、DM-33）：不碰数据库、不起进程。
 * 钉的是「平台在服务器上到底做什么」：没有 sudo、没有任何写操作、参数只经 "$n"、重定向只有丢掉和合并标准错误的两种。
 * 真脚本对着真目录跑的那一遍在 apps/api/src/data-map-probe.integration.test.ts（持续集成是 Linux）。
 */

const SCRIPTS = { measure: MEASURE_SCRIPT, audit: AUDIT_SCRIPT } as const;
const NAMES = Object.keys(SCRIPTS) as Array<keyof typeof SCRIPTS>;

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

describe("两支脚本常量", () => {
  it("恰好两支，都不是空的，彼此不同", () => {
    expect(NAMES.sort()).toEqual(["audit", "measure"]);
    for (const name of NAMES) expect(SCRIPTS[name].trim().length, name).toBeGreaterThan(0);
    expect(MEASURE_SCRIPT).not.toBe(AUDIT_SCRIPT);
  });

  it('参数只经 "$n"：没有一处 $数字 落在引号外面', () => {
    for (const name of NAMES) {
      expect(
        unquotedParams(SCRIPTS[name]),
        `${name}: ${unquotedParams(SCRIPTS[name]).join(" ")}`,
      ).toEqual([]);
    }
  });

  it("没有 sudo、su：全程零提权（规格 DM-33）", () => {
    for (const name of NAMES) expect(SCRIPTS[name], name).not.toMatch(/sudo|\bsu\b|run0/);
  });

  it("没有任何写操作：没有 rm、mkdir、mv、ln、cp、touch、tee、chmod、chown、>（写文件）", () => {
    const writes = [
      /\brm\b/,
      /\bmkdir\b/,
      /\bmv\b/,
      /\bln\b/,
      /\bcp\b/,
      /\btouch\b/,
      /\btee\b/,
      /\bchmod\b/,
      /\bchown\b/,
      />>/,
      /[^0-9&]>[^&]/,
    ];
    for (const name of NAMES) {
      for (const write of writes) {
        expect(write.test(SCRIPTS[name]), `${name} 里有写操作 ${String(write)}`).toBe(false);
      }
    }
  });

  it("重定向只有丢掉标准错误（2>/dev/null）一种；量不到靠 test 和父目录可不可进认，不认 stat 的报错原文", () => {
    for (const name of NAMES) {
      const redirects = SCRIPTS[name].match(/[12]?>[^\s|;)]*/g) ?? [];
      for (const redirect of redirects) expect(redirect, name).toBe("2>/dev/null");
    }
    expect(MEASURE_SCRIPT).toContain(
      'nexus_row "$g" "$i" unreadable "" "" "" "" "" "" "" "" "" permission',
    );
    expect(MEASURE_SCRIPT).toContain('nexus_row "$g" "$i" missing "" "" "" "" "" "" "" "" "" ""');
    // 每一处 nexus_row 都恰好十三个参数（含两个组号条号）。
    for (const line of MEASURE_SCRIPT.split("\n")) {
      if (!line.includes("nexus_row ")) continue;
      const args =
        line
          .slice(line.indexOf("nexus_row ") + "nexus_row ".length)
          .match(/"[^"]*"|\$\w+|[a-z]+/g) ?? [];
      expect(args, line).toHaveLength(13);
    }
    // 不跟随符号链接：顶层是链接的跳过（先于 -d）。
    const auditLines = AUDIT_SCRIPT.split("\n");
    expect(auditLines.findIndex((line) => line.includes('[ -L "$e" ] && continue'))).toBeLessThan(
      auditLines.findIndex((line) => line.includes('[ -d "$e" ] || continue')),
    );
    // 两张清单经 \037 传、脚本里换成行再逐行比（Windows 的 MSYS 外壳会拆带换行的参数，2026-12-04 实弹）。
    expect(AUDIT_SCRIPT).toContain(`printf '%s' "$2" | tr '\\037' '\\n' | grep -Fxq -- "$1"`);
    expect(LIST_SEPARATOR).toBe("\u001f");
  });

  it("量文件的脚本里每一处 stat 都带 -L，最近的在的祖先不是目录就算不在（2026-12-04 审查 D-01、D-03）", () => {
    // GNU 的 stat 不带 -L 量的是链接自己（大小是目标路径那串字符的长度）；真脚本的那一条在 data-map-probe，建不了链接的机器跳过，
    // 所以这里再钉一遍脚本原文——哪台机器上都跑得到。
    const stats = MEASURE_SCRIPT.match(/\bstat [^|\n]*/g) ?? [];
    expect(stats).toHaveLength(2);
    for (const stat of stats) expect(stat.startsWith("stat -L -c '%s %Y' "), stat).toBe(true);
    expect(MEASURE_SCRIPT).not.toMatch(/\bstat -c\b/);
    // 上一级是个普通文件：这条路径不可能在。先看是不是目录、再看可不可进。
    expect(MEASURE_SCRIPT).toContain('[ ! -d "$d" ] || [ -x "$d" ]');
  });

  it("完整性检查的脚本对名字带控制字符的顶层目录不量，回一行名字空着的 unreadable，在白名单和代码名单之前（2026-12-04 审查 D-02）", () => {
    // 这种名字进了 finding 那一行会把行搅乱（Windows 上建不出这样的目录，钉的是脚本原文）。
    const lines = AUDIT_SCRIPT.split("\n");
    const guard = lines.findIndex((line) =>
      line.includes('if [ "$(printf \'%s\' "$name" | tr -d \'[:cntrl:]\')" != "$name" ]; then'),
    );
    expect(guard, "脚本里找得到这一道判断").toBeGreaterThan(0);
    expect(lines[guard + 1]?.trim()).toBe("printf '%s\\tunreadable\\t\\n' \"$n\"");
    expect(lines[guard + 2]?.trim()).toBe("continue");
    expect(guard).toBeLessThan(
      lines.findIndex((line) => line.includes('nexus_listed "$name" "$whitelist"')),
    );
    expect(guard).toBeGreaterThan(
      lines.findIndex((line) => line.includes('[ -d "$e" ] || continue')),
    );
  });

  it("白名单恰是规格 DM-41 的十二个名字；封顶是阈值的四倍", () => {
    expect([...AUDIT_WHITELIST]).toEqual([
      ".git",
      "node_modules",
      ".venv",
      "venv",
      "__pycache__",
      "dist",
      "build",
      ".pytest_cache",
      ".mypy_cache",
      ".ruff_cache",
      ".idea",
      ".vscode",
    ]);
    expect(AUDIT_CAP_MULTIPLIER).toBe(4);
  });
});

describe("命令的拼法和认法", () => {
  it("一条命令是 [sh, -c, 脚本, nexus-data-map, 参数…]；scriptOf 按脚本原文认，认不出回 undefined", () => {
    const command = remoteCommand(MEASURE_SCRIPT, "/srv/apps/p/data", "1", "file", "data/app.db");
    expect(command.slice(0, 4)).toEqual(["sh", "-c", MEASURE_SCRIPT, "nexus-data-map"]);
    expect(command.slice(4)).toEqual(["/srv/apps/p/data", "1", "file", "data/app.db"]);
    expect(scriptOf(command)).toBe("measure");
    expect(scriptOf(remoteCommand(AUDIT_SCRIPT, "/srv/apps"))).toBe("audit");
    expect(scriptOf(["true"])).toBeUndefined();
    expect(scriptOf(["sh", "-c", "echo hi", "nexus-data-map"])).toBeUndefined();
    expect(scriptOf(["sh", "-c", `${MEASURE_SCRIPT} `, "nexus-data-map"])).toBeUndefined();
    expect(scriptOf(["bash", "-c", MEASURE_SCRIPT, "nexus-deploy"])).toBeUndefined();
  });

  it("数据根目录是工程目录里和 releases 并列的一层 data；不合成式的根目录、编号抛", () => {
    const P = "0123abcd-1111-2222-3333-444444444444";
    expect(dataRootOf("/srv/apps", P)).toBe(`/srv/apps/${P}/data`);
    expect(dataRootOf("/", P)).toBe(`/${P}/data`);
    expect(() => dataRootOf("srv/apps", P)).toThrow("不合成式");
    expect(() => dataRootOf("/srv/apps", "abc; rm -rf /")).toThrow("不合成式");
  });
});
