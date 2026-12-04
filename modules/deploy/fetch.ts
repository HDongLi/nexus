import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { runRemote, type StepFn } from "./commands.ts";
import { SCRIPTS } from "./remote.ts";
import { StepFailure } from "./sentences.ts";

/**
 * 取码这一步（规格 RL-40；设计 06b「七步」的取码一行，2026-11-30）：平台这边从裸仓导出要发的那个提交
 * （只读，和会话模块抽检出同款：tar 是二进制，不走执行器的文本输出）、算这份包的散列；服务器上建发布目录、
 * 把包传到中转位置、核对散列解开、确认声明在、删中转包。最后删平台这边的中转包。
 *
 * 120 秒是这一步的总时限，导出、建目录、传、解开各拿剩余的时间当 timeoutMs（设计的「一条链」）。
 * 失败时的几句：导不出来、连不上、传不过去（落不全）各一句，超时说上限——都由骨架翻，这里只认得出「落不全」。
 */

/** 中转包落在这里：平台数据目录下的 deploy/（规格 RL-40；设计的 `--output=<DATA_DIR>/deploy/<releaseId>.tar`）。 */
export const tarPathOf = (dataDir: string, releaseId: string): string =>
  join(dataDir, "deploy", `${releaseId}.tar`);

/** 一份文件的 sha256（十六进制）。流着算，不在内存里整份缓冲。 */
export async function sha256OfFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(path);
    stream.on("data", (chunk: Buffer | string) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve());
  });
  return hash.digest("hex");
}

export const fetchStep: StepFn = async (ctx, job, control, budget) => {
  const tarPath = tarPathOf(ctx.deps.dataDir, job.releaseId);
  let sha256: string;
  try {
    await mkdir(dirname(tarPath), { recursive: true });
    await ctx.deps.git.run([
      "--git-dir",
      ctx.deps.repoPathOf(job.projectId),
      "archive",
      "--format=tar",
      `--output=${tarPath}`,
      job.release.commit,
    ]);
    sha256 = await sha256OfFile(tarPath);
  } catch (err) {
    ctx.report("fetch", { releaseId: job.releaseId }, err);
    throw new StepFailure("要发的提交导不出来");
  }
  try {
    // 建发布目录：mkdir -p 连工程目录、releases 一并建出来（远端路径只由三样拼成，prepare 里已校验过）。
    const made = await runRemote(
      ctx,
      job,
      SCRIPTS.mkdir,
      [job.paths.releaseDir],
      budget.remaining(),
      control.signal,
    );
    if (made.exitCode !== 0) throw new StepFailure("服务器上建不了发布目录");
    // 建数据根目录（设计 13 裁决 1，2026-12-04 T-0097）：发布目录之外、和 releases 并列的一层，发布换了它不换。
    // 服务单元里 NEXUS_DATA_ROOT 指过去，所以它要从服务第一次启动起就在，工程不用自己建；量的时候它不在，
    // 声明的每条路径照实是 missing（规格 DM-14、DM-35）。建不成算取码失败：线上没动，和建发布目录同一个口径。
    const dataMade = await runRemote(
      ctx,
      job,
      SCRIPTS.mkdir,
      [job.paths.dataRoot],
      budget.remaining(),
      control.signal,
    );
    if (dataMade.exitCode !== 0) throw new StepFailure("服务器上建不了数据根目录");
    await ctx.deps.executor.upload(job.connection, tarPath, job.paths.incomingPath, {
      timeoutMs: budget.remaining(),
      signal: control.signal,
      traceId: job.releaseId,
    });
    const fetched = await runRemote(
      ctx,
      job,
      SCRIPTS.fetch,
      [job.paths.releaseDir, job.paths.incomingPath, sha256],
      budget.remaining(),
      control.signal,
    );
    if (fetched.exitCode !== 0) throw new StepFailure("传过去的包不完整");
  } finally {
    // 平台这边的中转包用完就删，成败都删；删不掉只记日志（下次启动不靠它，只是占地方）。
    await rm(tarPath, { force: true }).catch((err: unknown) => {
      ctx.deps.log.warn({ err, releaseId: job.releaseId }, "平台这边的中转包没有删掉");
    });
  }
  return { status: "passed" };
};
