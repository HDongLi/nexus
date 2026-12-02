// 到边缘的反向隧道怎么拼命令（T-0070，2026-12-02）。纯函数，单元测试逐个参数对（tunnel.test.ts）。
import type { TunnelConfig } from "./server-config.ts";

/** 用 PATH 上的 ssh：Windows 11 自带 OpenSSH 客户端（C:\Windows\System32\OpenSSH）。 */
export const SSH_EXECUTABLE = "ssh";

/**
 * 每个选项为什么在：
 * - -N：不执行远端命令，只留一条转发。
 * - ExitOnForwardFailure=yes：远端端口绑不上（上一条隧道的残留还占着）就退出，让常驻的那一层按退避重连；
 *   不加的话 ssh 会「连着但没有隧道」，看着活着、边缘打不过去。
 * - ServerAliveInterval=15 加 ServerAliveCountMax=4：对端没了（网络切换、机器睡眠）一分钟内察觉；不加的话
 *   半开的连接会一直挂着，边缘那头的端口被它占着，谁也接不上。
 * - BatchMode=yes：绝不向人提问（口令、短语）——任务计划底下没有人回答。
 * - StrictHostKeyChecking=yes：主机指纹不在 known_hosts 里就拒绝，不「第一次连上就信」。指纹由人核对后放进文件。
 * - UserKnownHostsFile：专用的指纹文件，放在 home\tunnel 下，不依赖服务账户的用户目录。
 * - -R 127.0.0.1:<remotePort>:127.0.0.1:<port>：只绑在边缘的回环上，不暴露公网；边缘的 nginx 把 /api/ 转过去。
 * - -p 放在最后：和说明里给的命令行同一个样子，排障时对着日志能一眼比出来。
 */
export function sshArgs(tunnel: TunnelConfig, apiPort: number): string[] {
  return [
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
    "-R",
    `127.0.0.1:${String(tunnel.remotePort)}:127.0.0.1:${String(apiPort)}`,
    `${tunnel.user}@${tunnel.host}`,
    "-p",
    String(tunnel.port),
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
