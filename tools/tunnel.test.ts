// 反向隧道的命令行怎么拼的单元测试（T-0070，2026-12-02）。用 Node 自带的测试器，同 trial.test.ts：
//   node --test "tools/tunnel.test.ts"
// 盖住：ssh 的参数逐个对、server.json 没有 tunnel 段时不拼命令、--print 的写法。退避序列在 serve.test.ts。
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { validateServerConfig } from "./server-config.ts";
import { printableCommand, quoteArg, sshArgs } from "./server-tunnel.ts";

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
