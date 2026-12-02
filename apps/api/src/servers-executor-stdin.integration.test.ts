import { buildSshArgs, createSshExecutor } from "@nexus/servers";
import { describe, expect, it } from "vitest";

/**
 * 真实执行器的标准输入（T-0071，2026-12-02）。单放一个文件：`servers-executor.integration.test.ts` 那边已经贴着
 * 单文件 400 行的上限，这一条再塞进去就超了；不拆那边已有的任何一块（编排者裁决）。
 *
 * 验的是 run 起的子进程一启动就关上标准输入。Windows 自带的 ssh 客户端在标准输入是一根永不结束的管道时，远端命令
 * 跑完后经常不退出（开发服务器上的对照实验：输入管道一直开着，6 次里 4 次卡住、每次都等到 15 秒被收掉；子进程启动后
 * 立刻关掉它的输入管道，6 次全退、每次 0.5 到 1 秒）。平台自己的验活探测、验证连接、发布里的每一条远端命令都走 run，
 * 所以探测约一半挂满超时、服务器页时通时断。
 *
 * 夹具最小：可执行文件换成 node，`preArgs` 是 `-e <脚本> --`，node 把 -- 之后的参数原样给 process.argv。
 * 钥匙文件只给一个路径——顶替 ssh 的脚本不读它，但不给的话执行器算没配好、run 一律拒绝。
 * 这里不建临时目录、不写文件。按表分类、超时、传文件那些仍在 `servers-executor.integration.test.ts`。
 */

const TARGET = { user: "deploy", host: "ok.example", port: 2222 };
const KEY_OPTIONS = { keyFile: "/keys/deploy", knownHostsFile: "/data/ssh/known_hosts" } as const;

/**
 * 「标准输入读到结束才退出」的脚本：`process.stdin.resume()` 把流接上，`end` 只在对端关掉管道时才来，来之前不退出。
 * 收到的参数原样写成一行 JSON，顺带验 run 那条命令被原样收到。
 */
const STDIN_END_SCRIPT = `
const args = process.argv.slice(1);
process.stdout.write(JSON.stringify(args));
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
`;

describe("run 起的子进程一启动就关上标准输入（T-0071，2026-12-02）", () => {
  it("只有标准输入读到结束才退出的 ssh：run 很快以退出码 0 落定，不是超时；那条命令被原样收到", async () => {
    // 超时给 5 秒（比用例的 30 秒上限小得多）：改之前子进程的标准输入一直开着、end 永远不来，红在「挂到超时、按
    // timed_out 拒绝」上（实测 5056 毫秒被收），不是红在 vitest 自己的上限上。
    // 传文件那一支没被一起关上，由 servers-executor.integration.test.ts 里「传文件」的四条守着。
    const started = performance.now();
    let timedOut = 0;
    const executor = createSshExecutor({
      ...KEY_OPTIONS,
      executable: process.execPath,
      preArgs: ["-e", STDIN_END_SCRIPT, "--"],
      onTimeout: () => {
        timedOut += 1;
      },
    });
    const output = await executor.run(TARGET, ["echo", "a b"], { timeoutMs: 5_000 });
    expect(performance.now() - started, "不该等到超时").toBeLessThan(4_000);
    expect(output.exitCode).toBe(0);
    expect(timedOut).toBe(0);
    // 子进程把 -- 之后的参数原样写回来：ssh 会收到的整条命令行和 buildSshArgs 拼出来的一字不差（含那条命令）。
    expect(JSON.parse(output.stdout)).toEqual(buildSshArgs(KEY_OPTIONS, TARGET, ["echo", "a b"]));
  }, 30_000);
});
