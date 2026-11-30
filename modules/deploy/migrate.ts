import { runRemote, type StepFn } from "./commands.ts";
import { SCRIPTS } from "./remote.ts";
import { StepFailure, migrationNote, parseMigrationList } from "./sentences.ts";

/**
 * 构建和迁移两步（规格 RL-41、RL-42；设计 06b「七步」的两行，2026-11-30）。两步都是「进这次的发布目录、
 * 执行声明里的一条命令」，命令是数据：经 STEP_SCRIPT 的 "$2" 交给远端的 sh -c，永不和平台写的脚本拼成一串。
 *
 * 迁移在切换之前（先迁移后换码：老代码兼容新结构，反过来会炸）、在构建之后的**这次**的发布目录里跑：
 * 先跑 list，真正的「待执行」由它定（裁决第 4 题）——列不出（非零退出、输出不是一行一个名字）这一步失败、线上没动；
 * 列出为空这一步跳过，留痕写「没有待执行的迁移」；不空就跑 apply，执行了哪几个写进步骤日志。
 * 待执行是什么、怎么算执行过，由工程的部署命令自己管，平台不替工程记。已经执行了的迁移不倒退。
 */

const LIST_FAILED = "待执行的迁移列不出来";
const APPLY_FAILED = "迁移没有跑成；已经执行了的迁移不倒退";

export const buildStep: StepFn = async (ctx, job, control, budget) => {
  const command = job.declaration.build;
  if (command === undefined) return { status: "skipped", reason: "部署声明里没有构建命令" };
  const result = await runRemote(
    ctx,
    job,
    SCRIPTS.step,
    [job.paths.releaseDir, command],
    budget.timeoutMs,
    control.signal,
  );
  if (result.exitCode !== 0) throw new StepFailure("构建没有跑成");
  return { status: "passed" };
};

export const migrateStep: StepFn = async (ctx, job, control, budget) => {
  const migrations = job.declaration.migrations;
  if (migrations === undefined) return { status: "skipped", reason: "部署声明里没有迁移命令" };
  // list 至多 migrateListMs（缺省 60 秒）；apply 拿这一步剩余的时间（缺省至多 600 秒）。
  const listed = await runRemote(
    ctx,
    job,
    SCRIPTS.step,
    [job.paths.releaseDir, migrations.list],
    Math.min(budget.remaining(), ctx.deps.tuning.migrateListMs),
    control.signal,
  );
  const pending = listed.exitCode === 0 ? parseMigrationList(listed.stdout) : undefined;
  if (pending === undefined) throw new StepFailure(LIST_FAILED);
  if (pending.length === 0) {
    return { status: "skipped", reason: "没有待执行的迁移", notes: ["没有待执行的迁移"] };
  }
  const applied = await runRemote(
    ctx,
    job,
    SCRIPTS.step,
    [job.paths.releaseDir, migrations.apply],
    budget.remaining(),
    control.signal,
  );
  if (applied.exitCode !== 0) throw new StepFailure(APPLY_FAILED);
  return { status: "passed", notes: [migrationNote(pending)] };
};
