import { createGitBackend, type GitBackend } from "@nexus/projects";
import type { Timers } from "@nexus/timers";
import { appendFile, readFile } from "node:fs/promises";

/**
 * 把 http-backend 换成 node 桩：几个桩脚本、起桩的执行器、读进程号的小抄、一个会抛的定时器（设计 07「验证」，2026-12-02 T-0074）。
 * 每个桩是一个 `node -e <脚本>` 的脚本：读环境变量（CGI 那几个）和标准输入，往标准输出写 CGI 头再写正文。
 * 桩脚本里不用同步调用、也不调 `process.exit`：L0 的「请求路径零同步」闸按文本扫整个 `apps/api/src`，
 * 这个文件不是 `.test.ts`，扫得到；写完等它自己退出，输出也正好都冲出去。只有集成测试和量测会 import 它。
 */

/**
 * 桩的执行器：`node -e <脚本> -- http-backend`。`env` 里给的变量盖在 CGI 变量上面：
 * 桩靠它知道把进程号写到哪（STUB_PID_FILE）、睡多久。
 * 给了 `pidFile`，就在拉起的那一刻替桩把进程号追加进去（2026-12-03，持续集成第 89 轮实弹）：
 * 桩可能来不及跑自己那一行——POSIX 上收进程是给整组发 SIGKILL，一起来就被收掉时（定时器抛错那一条）
 * 它永远写不出自己的进程号，测试就无从验「进程已结束」；Windows 上收进程要先起 taskkill，慢一百来毫秒，
 * 桩来得及写，所以本机是绿的。桩自己那一行照旧，同一个编号会写两遍，读的人不在乎。
 */
export function nodeBackend(
  script: string,
  env: NodeJS.ProcessEnv = {},
  pidFile?: string,
): GitBackend {
  const inner = createGitBackend({
    executable: process.execPath,
    preArgs: ["-e", script, "--"],
    env,
  });
  if (pidFile === undefined) return inner;
  return {
    async start(args, options) {
      const proc = await inner.start(args, options);
      if (proc.pid !== undefined)
        await appendFile(pidFile, `${String(proc.pid)}\n`).catch(() => undefined);
      return proc;
    },
  };
}

const FS = `const fs = require('node:fs');`;
/** 桩把自己的进程号追加进 STUB_PID_FILE（一行一个），测试据此验「进程已结束」。 */
const WRITE_PID = `${FS}
fs.promises.appendFile(process.env.STUB_PID_FILE, String(process.pid) + '\\n').catch(() => {});
`;

/** 收到第一块就写一行 CGI 头，再把收到的字节原样回显的桩（验流式和「请求体灌完要 end」）。
 *  给了 STUB_SEEN_FILE，就把收到第一块的时刻（Date.now()）写进去：验「客户端还没发完，桩已收到第一块」。 */
export const ECHO_STUB = `
${WRITE_PID}
let received = 0;
process.stdin.on('data', (chunk) => {
  if (received === 0) {
    if (process.env.STUB_SEEN_FILE) fs.promises.appendFile(process.env.STUB_SEEN_FILE, String(Date.now()) + '\\n').catch(() => {});
    process.stdout.write('Content-Type: application/x-stub\\r\\n\\r\\n');
  }
  received += chunk.length;
  process.stdout.write(chunk);
});
process.stdin.on('end', () => {
  if (received === 0) process.stdout.write('Content-Type: application/x-stub\\r\\n\\r\\n');
  process.stdout.write('\\nEOF');
});
`;

/** 写一块、等一会儿、再写一块的桩（验响应流式）：收完请求体，分两块回。 */
export const SLOW_REPLY_STUB = `
${WRITE_PID}
process.stdin.resume();
process.stdin.on('data', () => {});
process.stdin.on('end', () => {
  process.stdout.write('Content-Type: application/x-slow\\r\\n\\r\\nfirst\\n');
  setTimeout(() => process.stdout.write('second\\n'), Number(process.env.STUB_DELAY_MS ?? 300));
});
`;

/** 睡很久的桩（验时长上限）：到点被平台结束。 */
export const SLEEP_STUB = `
${WRITE_PID}
process.stdin.resume();
process.stdin.on('data', () => {});
process.stdin.on('end', () => setTimeout(() => {}, Number(process.env.STUB_SLEEP_MS ?? 60000)));
`;

/** 往标准错误写了 GIT_PROJECT_ROOT 的值之后以 3 退出的桩（规格 GA-20）。 */
export const FAIL_STUB = `
${WRITE_PID}
process.stdin.resume();
process.stdin.on('data', () => {});
process.stdin.on('end', () => {
  process.stderr.write('fatal: cannot open ' + process.env.GIT_PROJECT_ROOT + '/x.git\\n');
  process.exitCode = 3;
});
`;

/** 往标准错误写了远远超过管道容量（约 64 KiB）的桩，然后正常结束：标准错误要一直读，不然它卡住（设计 07 第 3 条）。 */
export const FLOOD_STUB = `
${WRITE_PID}
process.stdin.resume();
process.stdin.on('data', () => {});
process.stdin.on('end', () => {
  for (let i = 0; i < 64; i++) process.stderr.write('x'.repeat(4096) + '\\n');
  process.stdout.write('Content-Type: application/x-flood\\r\\n\\r\\nflooded\\n');
});
`;

/** 另起一个子进程（睡很久）再自己也睡很久的桩：收进程要连树收，孙子也要收得掉（规格 GA-18；Windows 上 git.exe 套 git-http-backend.exe 同理）。 */
export const TREE_STUB = `
${WRITE_PID}
const { spawn } = require('node:child_process');
const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 600000)'], { stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true });
fs.promises.appendFile(process.env.STUB_PID_FILE, String(child.pid) + '\\n').catch(() => {});
process.stdin.resume();
process.stdin.on('data', () => {});
process.stdin.on('end', () => setTimeout(() => {}, 60000));
`;

/** 桩写下的进程号（一行一个）：第一个是桩自己，后面是它起的子进程。 */
export async function stubPids(pidFile: string): Promise<number[]> {
  const text = await readFile(pidFile, "utf8").catch(() => "");
  return text
    .split("\n")
    .map((line) => Number.parseInt(line.trim(), 10))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

/** 一起定时器就抛的假件：造「平台自己出错」——进程已经起来了，处理函数中途炸（规格 GA-18 的第四种情形）。 */
export const throwingTimers: Timers = {
  set() {
    throw new Error("平台自己出的错：定时器起不来");
  },
  clear() {},
};
