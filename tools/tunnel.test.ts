// 反向隧道和本地转发的命令行怎么拼的单元测试（T-0070、T-0076，2026-12-02）。用 Node 自带的测试器，同 trial.test.ts：
//   node --test "tools/tunnel.test.ts"
// 盖住：ssh 的参数逐个对、server.json 没有 tunnel 段时不拼命令、--print 的写法、forwards 的校验和 -L 的命令行。
// 真起 tunnel.ts 的在 tunnel-run.test.ts；退避序列在 serve.test.ts。
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { validateServerConfig } from "./server-config.ts";
import {
  forwardArgs,
  forwardLabel,
  printableCommands,
  printableCommand,
  quoteArg,
  sshArgs,
} from "./server-tunnel.ts";

const home = join(tmpdir(), "nexus2-home");
const minimal = {
  port: 4260,
  publicOrigin: "https://nexus.example.com",
  dataDir: "data",
  projectsRoot: "projects",
  logDir: "logs",
};

function tunnelOf(extra: Record<string, unknown> = {}) {
  return {
    user: "edge",
    host: "gate.example.com",
    port: 22,
    remotePort: 18210,
    keyFile: "tunnel/id_ed25519",
    knownHostsFile: "tunnel/known_hosts",
    ...extra,
  };
}

function validatedTunnel(extra: Record<string, unknown> = {}) {
  const result = validateServerConfig({ ...minimal, tunnel: tunnelOf(extra) }, home);
  assert.ok(result.ok);
  assert.ok(result.config.tunnel !== undefined);
  return { config: result.config, tunnel: result.config.tunnel };
}

test("ssh 的参数逐个对：选项、钥匙和指纹文件的绝对路径、-R、user@host、-p", () => {
  const { config, tunnel } = validatedTunnel({ port: 2222 });
  assert.deepEqual(sshArgs(tunnel, config.port), [
    "-N",
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=4",
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    `UserKnownHostsFile=${join(home, "tunnel", "known_hosts")}`,
    "-i",
    join(home, "tunnel", "id_ed25519"),
    "-R",
    "127.0.0.1:18210:127.0.0.1:4260",
    "edge@gate.example.com",
    "-p",
    "2222",
  ]);
});

test("-R 两头都指死：远端是 tunnel.remotePort 的回环，本地是 server.json 的 port 的回环", () => {
  const { config, tunnel } = validatedTunnel({ remotePort: 28210 });
  const forward = sshArgs(tunnel, config.port);
  const at = forward.indexOf("-R");
  assert.equal(forward[at + 1], "127.0.0.1:28210:127.0.0.1:4260");
  // -N：不执行远端命令；全程没有一个参数是远端命令。
  assert.equal(forward[0], "-N");
  assert.equal(forward.at(-2), "-p");
  assert.equal(forward.at(-1), "22");
});

test("server.json 没有 tunnel 段：配置照样通过，但确实没有隧道可拼", () => {
  const result = validateServerConfig(minimal, home);
  assert.ok(result.ok);
  assert.equal(result.config.tunnel, undefined);
  assert.equal("tunnel" in result.config, false);
});

test("tunnel 段不合法，整份配置就不合法", () => {
  const result = validateServerConfig({ ...minimal, tunnel: tunnelOf({ remotePort: 0 }) }, home);
  assert.equal(result.ok, false);
  assert.deepEqual(result.problems, ["remotePort：要是 1 到 65535 的整数（JSON 里不加引号）"]);
});

test("--print：一行能粘到终端的命令，带空白的参数两头加引号，钥匙只出现路径", () => {
  const { config, tunnel } = validatedTunnel({ keyFile: "tunnel dir/id_ed25519" });
  const line = printableCommand(tunnel, config.port);
  assert.ok(line.startsWith("ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 "), line);
  // 指纹文件的路径里没有空白，不加引号；钥匙的目录名里有空格，两头加引号。
  assert.ok(line.includes(`-o UserKnownHostsFile=${join(home, "tunnel", "known_hosts")} -i "`));
  assert.ok(line.includes(`-i "${join(home, "tunnel dir", "id_ed25519")}"`));
  assert.ok(line.endsWith(" edge@gate.example.com -p 22"));
  assert.equal(quoteArg("a b"), '"a b"');
  assert.equal(quoteArg("C:\\nexus2\\tunnel\\id_ed25519"), "C:\\nexus2\\tunnel\\id_ed25519");
});

// ---- 本地转发（T-0076）----

function withForwards(forwards: unknown) {
  return validateServerConfig({ ...minimal, tunnel: tunnelOf({ forwards }) }, home);
}

test("forwards 缺省：没有这个键，配置通过，结果里也没有这个键", () => {
  const result = withForwards(undefined);
  assert.ok(result.ok);
  assert.equal("forwards" in (result.config.tunnel ?? {}), false);
});

test("forwards 合法：三条都原样收下，键的顺序不影响", () => {
  const result = withForwards([
    { listenPort: 12022, targetHost: "10.0.0.5", targetPort: 22 },
    { targetPort: 8080, listenPort: 13080, targetHost: "host.lan" },
    { listenPort: 1, targetHost: "h", targetPort: 65535 },
  ]);
  assert.ok(result.ok);
  assert.deepEqual(result.config.tunnel?.forwards, [
    { listenPort: 12022, targetHost: "10.0.0.5", targetPort: 22 },
    { listenPort: 13080, targetHost: "host.lan", targetPort: 8080 },
    { listenPort: 1, targetHost: "h", targetPort: 65535 },
  ]);
});

test("forwards 是空数组：算「没有转发」，配置通过，不起任何 ssh", () => {
  const result = withForwards([]);
  assert.ok(result.ok);
  assert.deepEqual(result.config.tunnel?.forwards, []);
});

test("forwards 端口重复：说清是第几项、和第几项撞了", () => {
  const result = withForwards([
    { listenPort: 12022, targetHost: "a.lan", targetPort: 22 },
    { listenPort: 13080, targetHost: "b.lan", targetPort: 80 },
    { listenPort: 12022, targetHost: "c.lan", targetPort: 22 },
  ]);
  assert.equal(result.ok, false);
  assert.deepEqual(result.problems, [
    "tunnel.forwards 第 3 项：listenPort 和第 1 项重复（同一个本机端口只能有一个人听）",
  ]);
});

test("forwards 形状不对：不是数组、某一项不是对象、缺项、端口号越界、主机带空白或冒号，各说一句", () => {
  assert.deepEqual(problemsOf({ ...minimal, tunnel: tunnelOf({ forwards: "x" }) }), [
    "tunnel.forwards：要是一个数组（方括号括起来的那一种）",
  ]);
  // 项从 1 数，说清是哪一项；一项里有几处不对一次列全。
  assert.deepEqual(
    problemsOf({
      ...minimal,
      tunnel: tunnelOf({ forwards: [{ listenPort: 12022 }] }),
    }),
    [
      "tunnel.forwards 第 1 项：缺少必填的一项：targetHost",
      "tunnel.forwards 第 1 项：缺少必填的一项：targetPort",
    ],
  );
  assert.deepEqual(
    problemsOf({
      ...minimal,
      tunnel: tunnelOf({
        forwards: ["x", null, { listenPort: "12022", targetHost: "a.lan", targetPort: 22 }],
      }),
    }),
    [
      "tunnel.forwards 第 1 项不是对象",
      "tunnel.forwards 第 2 项不是对象",
      "tunnel.forwards 第 3 项：listenPort：要是 1 到 65535 的整数（JSON 里不加引号）",
    ],
  );
  assert.deepEqual(
    problemsOf({
      ...minimal,
      tunnel: tunnelOf({ forwards: [{ listenPort: 0, targetHost: "a.lan", targetPort: 70000 }] }),
    }),
    [
      "tunnel.forwards 第 1 项：listenPort：要是 1 到 65535 的整数（JSON 里不加引号）",
      "tunnel.forwards 第 1 项：targetPort：要是 1 到 65535 的整数（JSON 里不加引号）",
    ],
  );
  for (const targetHost of ["a b", "a\tb", "", 42, "a:b", "::1"]) {
    const problems = problemsOf({
      ...minimal,
      tunnel: tunnelOf({ forwards: [{ listenPort: 12022, targetHost, targetPort: 22 }] }),
    });
    assert.equal(problems.length, 1, `targetHost=${String(targetHost)}`);
    assert.match(problems[0] ?? "", /^tunnel\.forwards 第 1 项：targetHost：/u);
  }
  // 多出来的键和 tunnel 段一样不收：拼错的 targetProt 不会悄悄变成「用默认值」。
  assert.deepEqual(
    problemsOf({
      ...minimal,
      tunnel: tunnelOf({
        forwards: [{ listenPort: 12022, targetHost: "a.lan", targetPort: 22, targetProt: 1 }],
      }),
    }),
    ["tunnel.forwards 第 1 项不认识的键：targetProt（拼错了？多出来的一项不生效，所以干脆不起）"],
  );
});

test("-L 逐个参数对：和反向隧道同一份账号、主机、端口、钥匙、指纹文件和选项，只听本机回环", () => {
  const { config, tunnel } = validatedTunnel({ port: 2222, keyFile: "tunnel dir/id_ed25519" });
  assert.deepEqual(
    forwardArgs(tunnel, { listenPort: 12022, targetHost: "inner.lan", targetPort: 2022 }),
    [
      "-N",
      "-o",
      "ExitOnForwardFailure=yes",
      "-o",
      "ServerAliveInterval=15",
      "-o",
      "ServerAliveCountMax=4",
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=yes",
      "-o",
      `UserKnownHostsFile=${join(home, "tunnel", "known_hosts")}`,
      "-i",
      join(home, "tunnel dir", "id_ed25519"),
      "-L",
      "127.0.0.1:12022:inner.lan:2022",
      "edge@gate.example.com",
      "-p",
      "2222",
    ],
  );
  // 反向隧道那一条不受 forwards 影响：和 T-0070 时一个字不差。
  const reverse = sshArgs(tunnel, config.port);
  assert.equal(reverse[reverse.indexOf("-R") + 1], "127.0.0.1:18210:127.0.0.1:4260");
  assert.equal(reverse.includes("-L"), false);
});

test("-L 的目标和反向隧道差在两处：-L 换 -R，本机一侧指死回环、远端一侧是清单里给的主机和端口", () => {
  const { config, tunnel } = validatedTunnel({});
  const forward = forwardArgs(tunnel, {
    listenPort: 12022,
    targetHost: "inner.lan",
    targetPort: 2022,
  });
  const reverse = sshArgs(tunnel, config.port);
  // 选项、钥匙、指纹文件、user@host、-p 全都一字不差，只有转发那一个参数不同。
  const head = (args: string[], flag: string) => args.slice(0, args.indexOf(flag));
  const tail = (args: string[], flag: string) => args.slice(args.indexOf(flag) + 2);
  assert.deepEqual(head(forward, "-L"), head(reverse, "-R"));
  assert.deepEqual(tail(forward, "-L"), tail(reverse, "-R"));
  assert.equal(forward.includes("-R"), false);
});

test("--print：反向隧道一行、每条转发各一行，都带空白的参数加引号，钥匙只出现路径", () => {
  const { config, tunnel } = validatedTunnel({
    keyFile: "tunnel dir/id_ed25519",
    forwards: [
      { listenPort: 12022, targetHost: "inner.lan", targetPort: 22 },
      { listenPort: 13080, targetHost: "10.0.0.5", targetPort: 8080 },
    ],
  });
  const lines = printableCommands(config);
  assert.equal(lines.length, 3);
  assert.equal(lines[0], printableCommand(tunnel, config.port));
  assert.ok(lines[0]?.includes(`-R 127.0.0.1:18210:127.0.0.1:4260 edge@gate.example.com -p 22`));
  assert.ok(
    lines[1]?.includes(
      `-i "${join(home, "tunnel dir", "id_ed25519")}" -L 127.0.0.1:12022:inner.lan:22`,
    ),
  );
  assert.ok(
    lines[2]?.includes(
      `-i "${join(home, "tunnel dir", "id_ed25519")}" -L 127.0.0.1:13080:10.0.0.5:8080`,
    ),
  );
  for (const line of lines) {
    assert.ok(line.startsWith("ssh -N -o ExitOnForwardFailure=yes "), line);
    assert.ok(line.endsWith(" edge@gate.example.com -p 22"), line);
    assert.equal(line.includes("BEGIN"), false, "钥匙的内容不出现");
  }
});

test("没有 forwards 时 --print 只打反向隧道那一行（和 T-0070 时一字不差）", () => {
  const { config, tunnel } = validatedTunnel({});
  assert.deepEqual(printableCommands(config), [printableCommand(tunnel, config.port)]);
  const empty = validateServerConfig({ ...minimal, tunnel: tunnelOf({ forwards: [] }) }, home);
  assert.ok(empty.ok);
  assert.deepEqual(printableCommands(empty.config), [
    printableCommand(empty.config.tunnel ?? tunnel, empty.config.port),
  ]);
});

test("日志前缀：反向隧道不带前缀（和 T-0070 一字不差），转发按监听端口标", () => {
  assert.equal(forwardLabel(), "");
  assert.equal(
    forwardLabel({ listenPort: 12022, targetHost: "a.lan", targetPort: 22 }),
    "转发 12022：",
  );
});

function problemsOf(raw: unknown): string[] {
  const result = validateServerConfig(raw, home);
  if (result.ok) assert.fail("这一份本来就该不合法");
  return result.problems;
}
