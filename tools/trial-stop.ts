// 试用停止器（T-0057，2026-11-30）：stop.bat 和 start.sh --stop 调它。
// 铁律：只收启动器自己起的。做法是「按端口找 → 核对是不是自己人 → 才按进程树结束」：
//   1. 读数据目录里的 trial.json，拿上一次起服务的后端端口、页面端口和启动器（tools/dev.ts）的进程号；
//   2. 看这两个端口上现在是谁在听，逐个核对（命令行里带本仓的路径，或者父亲是核对过的启动器）；
//   3. 核对过的按进程树结束；端口上是别的程序就一个不动，照实说；
//   4. 再探一次端口，打印「已停，端口 X、Y 已空」。没有在跑的就照实说。
// 绝不按「命令行里有 node」这种宽条件杀：那会把别的项目的服务一起收掉。
import {
  isRunning,
  markStopped,
  readRecord,
  withStopRequested,
  writeRecord,
  type Running,
} from "./trial-record.ts";
import {
  isAlive,
  isOurLauncher,
  isOurs,
  killTree,
  pidsOnPort,
  portFree,
  processesInfo,
  sleep,
  type ProcessInfo,
} from "./trial-procs.ts";

export interface StopHooks {
  /** 打印一行（窗口里给人看的）。 */
  log: (line: string) => void;
  /** 等一小会儿（测试里拨成 0）。 */
  pause?: (ms: number) => Promise<void>;
}

/** 这两个端口上的进程要不要收：核对结果，一人一份。 */
export interface PortVerdict {
  port: number;
  /** 核对过的、要收的进程号。 */
  ours: number[];
  /** 在听但不是自己人的进程号（不动）。 */
  others: number[];
}

/** 按进程号查命令行和父亲，核对是不是自己人（纯逻辑；查进程那一半在下面 stopTrial 里先做好）。 */
export function judgePort(
  port: number,
  pids: readonly number[],
  known: ReadonlyMap<number, ProcessInfo>,
  repoRoot: string,
  launcherPid: number,
): PortVerdict {
  const ours: number[] = [];
  const others: number[] = [];
  for (const pid of pids) {
    const info = known.get(pid);
    if (info !== undefined && isOurs(info, known, repoRoot, launcherPid)) ours.push(pid);
    else others.push(pid);
  }
  return { port, ours, others };
}

/** 端口两边都空了才算停干净。 */
export function allFree(
  verdicts: readonly PortVerdict[],
  free: ReadonlyMap<number, boolean>,
): boolean {
  return verdicts.every((verdict) => free.get(verdict.port) === true);
}

export async function stopTrial(root: string, dataDir: string, hooks: StopHooks): Promise<number> {
  const log = hooks.log;
  const pause = hooks.pause ?? sleep;
  const record = await readRecord(dataDir);
  if (!record.ok) {
    log(`数据目录里的 trial.json 读不出来（${record.reason}），停止器不知道该收哪两个端口。`);
    log("先关掉启动器的窗口（关窗就停了）；端口上还有东西的话，是别的程序，这个停止器不碰。");
    return 1;
  }
  const running: Running | undefined = record.value.running;
  if (!isRunning(record.value) || running === undefined) {
    log("没有在跑的服务。要起服务，双击 start.bat。");
    return 0;
  }
  const ports = [running.apiPort, running.webPort];
  log(
    `记录里写着：后端端口 ${String(running.apiPort)}、页面端口 ${String(running.webPort)}，起于 ${running.startedAt}。`,
  );

  const found = await Promise.all(ports.map((port) => pidsOnPort(port)));
  const launcherKnown = await processesInfo([running.launcherPid]);
  const launcherAlive = isOurLauncher(running.launcherPid, launcherKnown, root);
  const known = await processesInfo([
    ...found.flat(),
    ...(launcherAlive ? [running.launcherPid] : []),
  ]);
  const verdicts = found.map((pids, i) =>
    judgePort(ports[i] ?? 0, pids, known, root, running.launcherPid),
  );

  // 先记一笔再动手：启动器看到两个进程没了时会去读记录，知道这是被停的，不是自己倒的。
  if (verdicts.some((verdict) => verdict.ours.length > 0))
    await writeRecord(dataDir, withStopRequested(record.value));

  for (const verdict of verdicts) {
    for (const pid of verdict.others) {
      const name = known.get(pid)?.commandLine ?? "";
      log(
        `端口 ${String(verdict.port)} 上现在是别的程序（进程 ${String(pid)}${name === "" ? "" : "：" + name.slice(0, 80)}），没动它。`,
      );
    }
    if (verdict.ours.length > 0) {
      log(
        `端口 ${String(verdict.port)}：收掉 ${verdict.ours.map((pid) => `进程 ${String(pid)}`).join("、")}（启动器自己起的）。`,
      );
      for (const pid of verdict.ours) await killTree(pid);
    }
  }

  // 启动器还在的话，它看到两个进程没了会自己退出（tools/dev.ts：一个倒了另一个也不独活）。
  if (launcherAlive) {
    const until = Date.now() + 8_000;
    while (Date.now() < until && (await isAlive(running.launcherPid))) await pause(250);
  }

  const free = new Map<number, boolean>();
  const until = Date.now() + 15_000;
  while (Date.now() < until) {
    for (const port of ports) free.set(port, await portFree(port));
    if (allFree(verdicts, free)) break;
    await pause(300);
  }
  const label = ports.map((port) => String(port)).join("、");
  const touched = verdicts.some((verdict) => verdict.ours.length > 0);
  const occupied = verdicts.some((verdict) => verdict.others.length > 0);
  if (allFree(verdicts, free)) {
    log(
      touched
        ? `已停，端口 ${label} 已空。`
        : `没有在跑的服务：记录是旧的（上一次没来得及记下停下的时刻），端口 ${label} 上本来就没有东西。记录已经改成「已停」。`,
    );
  } else {
    const busy = ports.filter((port) => free.get(port) !== true);
    log(
      occupied
        ? `收了，但端口 ${busy.map(String).join("、")} 还被占着：上面说过是别的程序的那几个端口不归停止器管。`
        : `收了，但端口 ${busy.map(String).join("、")} 还没空，稍等几秒再看一眼。`,
    );
  }

  // 端口都空了：记下「停了」。这一节启动器自己退出时也会记一遍；两边记的是同一件事，谁后写都一样。
  // 写的时候带上前面那个记号：手上这份是动手之前读的，不带的话会把记号盖掉，启动器就分不清是被停的还是自己倒的。
  if (allFree(verdicts, free)) {
    await writeRecord(
      dataDir,
      markStopped(withStopRequested(record.value), new Date().toISOString()),
    );
  }
  return allFree(verdicts, free) ? 0 : 1;
}
