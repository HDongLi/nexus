// 到边缘的反向隧道和本地转发怎么拼命令（T-0070、T-0076，2026-12-02）。纯函数，单元测试逐个参数对（tunnel.test.ts）。
import type { ForwardSpec, ServerConfig, TunnelConfig } from "./server-config.ts";

/** 用 PATH 上的 ssh：Windows 11 自带 OpenSSH 客户端（C:\Windows\System32\OpenSSH）。 */
export const SSH_EXECUTABLE = "ssh";

/**
 * 反向隧道和每条本地转发共用的那一段（T-0076 抽出来：两条命令只差转发那一个参数，其余必须一字不差）。
 * 每个选项为什么在：
 * - -N：不执行远端命令，只留一条转发。
 * - ExitOnForwardFailure=yes：转发指定的端口绑不上（远端的 remotePort 被上一条隧道的残留占着；本机的 listenPort
 *   被上一条转发的残留占着）就退出，让常驻的那一层按退避重连；不加的话 ssh 会「连着但没有隧道」，看着活着、打不过去。
 * - ServerAliveInterval=15 加 ServerAliveCountMax=4：对端没了（网络切换、机器睡眠）一分钟内察觉；不加的话
 *   半开的连接会一直挂着，端口被它占着，谁也接不上。
 * - BatchMode=yes：绝不向人提问（口令、短语）——任务计划底下没有人回答。
 * - StrictHostKeyChecking=yes：主机指纹不在 known_hosts 里就拒绝，不「第一次连上就信」。指纹由人核对后放进文件。
 * - UserKnownHostsFile：专用的指纹文件，放在 home\tunnel 下，不依赖服务账户的用户目录。
 * - user@host 放在转发之后：和说明里给的命令行同一个样子，排障时对着日志能一眼比出来。
 * - -p 放在最后：同上。
 */
function commonArgs(tunnel: TunnelConfig): { head: string[]; tail: string[] } {
  return {
    head: [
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
      `UserKnownHostsFile=${tunnel.knownHostsFile}`,
      "-i",
      tunnel.keyFile,
    ],
    tail: [`${tunnel.user}@${tunnel.host}`, "-p", String(tunnel.port)],
  };
}

/**
 * 到边缘的反向隧道。
 * -R 127.0.0.1:<remotePort>:127.0.0.1:<port>：只绑在边缘的回环上，不暴露公网；边缘的 nginx 把 /api/ 转过去。
 */
export function sshArgs(tunnel: TunnelConfig, apiPort: number): string[] {
  const { head, tail } = commonArgs(tunnel);
  return [
    ...head,
    "-R",
    `127.0.0.1:${String(tunnel.remotePort)}:127.0.0.1:${String(apiPort)}`,
    ...tail,
  ];
}

/** 给人看、也方便粘到终端里的写法：带空白的参数两头加双引号（路径里没有引号，不替它转义）。 */
export function quoteArg(arg: string): string {
  return /\s/u.test(arg) ? `"${arg}"` : arg;
}

/** `--print` 打出来的那一行。钥匙只出现路径，内容谁都不读。 */
export function printableCommand(tunnel: TunnelConfig, apiPort: number): string {
  return [SSH_EXECUTABLE, ...sshArgs(tunnel, apiPort)].map(quoteArg).join(" ");
}

/**
 * 一条本地转发（T-0076）：`ssh -N -L 127.0.0.1:<listenPort>:<targetHost>:<targetPort>`。
 * 选项、钥匙、指纹文件、账号、主机、端口和反向隧道一字不差（commonArgs 那段注释逐条都适用）。
 * 两头为什么这么写：
 * - 127.0.0.1:<listenPort>：只绑本机回环，这一台机器上的别的机器连不进来；平台的服务器登记指向的就是这个端口。
 * - <targetHost>:<targetPort>：边缘那一头看过去的目标（边缘回环地址上的一个端口，或边缘能路由到的一台内网机器）。
 *   主机名不含冒号（server-config.ts 校验过），所以 -L 的参数靠冒号分段不会歧义。
 */
export function forwardArgs(tunnel: TunnelConfig, forward: ForwardSpec): string[] {
  const { head, tail } = commonArgs(tunnel);
  return [
    ...head,
    "-L",
    `127.0.0.1:${String(forward.listenPort)}:${forward.targetHost}:${String(forward.targetPort)}`,
    ...tail,
  ];
}

/**
 * 日志里标出是哪一条（T-0076）：反向隧道不带前缀——它的每一行和 T-0070 时一字不差（没有 forwards 时整份日志都不变）；
 * 每条转发前面带「转发 <监听端口>」。按监听端口标：清单里不重复（校验保证），而且在 tunnel.log 里一眼能对上
 * 「本机哪个端口不通」。tunnel 段本身不是必须的：前缀只看转发。
 */
export function forwardLabel(forward?: ForwardSpec): string {
  return forward === undefined ? "" : `转发 ${String(forward.listenPort)}：`;
}

/**
 * `--print` 打出来的几行：反向隧道一行，之后每条转发各一行。没有 forwards 就只有第一行（和 T-0070 一字不差）。
 * 只打路径、不读钥匙（printableCommand 同一个口径）。
 */
export function printableCommands(config: ServerConfig): string[] {
  const tunnel = config.tunnel;
  if (tunnel === undefined) return [];
  return [
    printableCommand(tunnel, config.port),
    ...(tunnel.forwards ?? []).map((forward) =>
      [SSH_EXECUTABLE, ...forwardArgs(tunnel, forward)].map(quoteArg).join(" "),
    ),
  ];
}
