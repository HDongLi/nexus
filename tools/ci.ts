// CI status from this machine, without `gh` (2026-11-29).
//
//   node tools/ci.ts                 # newest run on main: conclusion and per-job failed steps
//   node tools/ci.ts --wait [<sha>]  # poll until the run for <sha> (default HEAD) completes
//   node tools/ci.ts --history [N]   # last N runs (default 30) as one line each, oldest first
//
// Why this exists: the job LOG download needs admin rights (403 for everyone else), but the
// check-run ANNOTATIONS and the per-STEP conclusions are anonymous reads. The annotations carry
// the red assertion text itself (vitest / Playwright), which is what actually diagnoses a
// failure. On 2026-11-29 the CI had been red for nine runs while every local gate was green;
// reading the annotations located all three Linux-only causes in minutes, after two rounds of
// guessing from the job names had been wrong. Do not guess: read the annotation.
//
// The owner/repo is read from the `github` remote, never hardcoded. No token: unauthenticated
// API reads are rate-limited to 60/hour, which this tool stays far below.
import { execFileSync } from "node:child_process";

interface Run {
  id: number;
  run_number: number;
  head_sha: string;
  status: string;
  conclusion: string | null;
  created_at: string;
  head_commit: { message: string };
}
interface Step {
  name: string;
  conclusion: string | null;
}
interface Job {
  id: number;
  name: string;
  conclusion: string | null;
  status: string;
  steps: Step[];
}
interface Annotation {
  annotation_level: string;
  path: string;
  start_line: number;
  message: string;
}

const API = "https://api.github.com";
const args = process.argv.slice(2);
const flag = (name: string): boolean => args.includes(name);
const value = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? (args[i + 1] ?? undefined) : undefined;
};

function repo(): string {
  const url = execFileSync("git", ["remote", "get-url", "github"], { encoding: "utf8" }).trim();
  const ssh = /^git@github\.com:([^/]+)\/(.+?)(?:\.git)?$/.exec(url);
  const https = /^https:\/\/github\.com\/([^/]+)\/(.+?)(?:\.git)?$/.exec(url);
  const m = ssh ?? https;
  const owner = m?.[1];
  const name = m?.[2];
  if (owner === undefined || name === undefined) throw new Error(`github 远端的地址认不出：${url}`);
  return `${owner}/${name}`;
}

// 有 GITHUB_TOKEN 就带上（认证请求每小时 5000 次；匿名的 60 次，等一轮 CI 就能耗尽——2026-11-29 实弹：
// 一晚上查了十几轮，额度用完后监视脚本直接退出，CI 的结论反而拿不到）。没有就匿名。token 不进日志。
const TOKEN = process.env["GITHUB_TOKEN"] ?? process.env["GH_TOKEN"];

async function get<T>(path: string): Promise<T> {
  const res = await fetch(`${API}/repos/${repo()}${path}`, {
    headers: {
      "user-agent": "nexus-tools-ci",
      ...(TOKEN === undefined || TOKEN === "" ? {} : { authorization: `Bearer ${TOKEN}` }),
    },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    const anonymous = TOKEN === undefined || TOKEN === "";
    const hint =
      res.status === 403
        ? anonymous
          ? "（匿名额度每小时 60 次已用完：等一小时，或设 GITHUB_TOKEN 环境变量——认证请求每小时 5000 次）"
          : "（token 没有读这个仓的权限，或已过期）"
        : "";
    const remaining = res.headers.get("x-ratelimit-remaining");
    throw new Error(
      `${path} → HTTP ${res.status}${hint}${remaining === null ? "" : `；剩余额度 ${remaining}`}`,
    );
  }
  return (await res.json()) as T;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const short = (name: string): string => name.replace("Run node tools/gates/", "");
// 每条失败注解打前几行、每行截到多少字符。原来只打第一行（2026-11-30，T-0040 实弹：#34 的红是
// `expect(runningId, <整段 warn/error 日志>).toBeDefined()`，第一行只有「AssertionError: warn/error 日志：」，
// 后面跟着的是别的用例留在日志里的几行报错——只打第一行看不出断言是什么，读的人差一点被带偏）。
const ANNOTATION_LINES = 12;
const ANNOTATION_LINE_CHARS = 220;

async function describe(run: Run): Promise<void> {
  const jobs = await get<{ jobs: Job[] }>(`/actions/runs/${run.id}/jobs`);
  console.log(
    `run #${run.run_number} ${run.head_sha.slice(0, 7)} → ${run.conclusion ?? run.status}`,
  );
  for (const j of jobs.jobs) {
    const failed = j.steps.filter((s) => s.conclusion === "failure").map((s) => short(s.name));
    console.log(
      `  ${String(j.conclusion ?? j.status).padEnd(10)} ${j.name}${failed.length ? `  FAIL@${failed.join(",")}` : ""}`,
    );
    if (failed.length === 0) continue;
    const notes = await get<Annotation[]>(`/check-runs/${j.id}/annotations`).catch(() => []);
    for (const a of notes) {
      if (a.annotation_level !== "failure" || a.path.startsWith(".github")) continue;
      const where = `${String(a.path.split("/").pop())}:${a.start_line}`;
      const lines = a.message.split("\n");
      // 第一行照旧跟在文件路径后面（认这一行格式的脚本不受影响）；后面几行缩进对齐，接在下面。
      for (const [index, line] of lines.slice(0, ANNOTATION_LINES).entries()) {
        const text = line.slice(0, ANNOTATION_LINE_CHARS);
        console.log(index === 0 ? `      · ${where} ${text}` : `        ${text}`);
      }
      if (lines.length > ANNOTATION_LINES) {
        console.log(
          `        ……（这条注解共 ${String(lines.length)} 行，只打前 ${String(ANNOTATION_LINES)} 行）`,
        );
      }
    }
  }
}

async function newest(n: number): Promise<Run[]> {
  const r = await get<{ workflow_runs: Run[] }>(`/actions/runs?per_page=${n}`);
  return [...r.workflow_runs].sort((a, b) => a.run_number - b.run_number);
}

if (flag("--history")) {
  const n = Number(value("--history") ?? 30);
  for (const r of await newest(n)) {
    const head = (r.head_commit.message.split("\n").at(0) ?? "").slice(0, 44);
    console.log(
      `#${String(r.run_number).padStart(3)} ${r.head_sha.slice(0, 7)} ${String(r.conclusion ?? r.status).padEnd(10)} ${r.created_at.slice(5, 16)} ${head}`,
    );
  }
} else if (flag("--wait")) {
  const sha = (
    value("--wait") ?? execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" })
  ).trim();
  const deadline = Date.now() + 30 * 60_000;
  // 轮询退避：前两分钟每 30 秒（多数失败在 install 阶段就很早露头），之后每 75 秒——一轮 CI
  // 约 10 分钟只要十来次请求，匿名的 60 次/小时也够等好几轮（2026-11-29 实弹：固定 45 秒把额度耗尽）。
  let polls = 0;
  for (;;) {
    try {
      const run = (await newest(5)).find((r) => r.head_sha.startsWith(sha));
      if (run?.status === "completed") {
        await describe(run);
        process.exit(run.conclusion === "success" ? 0 : 1);
      }
      console.log(
        run ? `run #${run.run_number} ${run.status}…` : `${sha.slice(0, 7)} 还没有触发 run…`,
      );
    } catch (err) {
      // 额度用完不算失败：报一句、歇五分钟再问。真出错的结论在 Actions 页上也不会丢。
      console.log(`这一轮没问出来：${String(err).slice(0, 200)}；五分钟后再问`);
      await sleep(5 * 60_000);
      continue;
    }
    if (Date.now() > deadline) {
      console.log(`等了 30 分钟，${sha.slice(0, 7)} 的 CI 还没有结论`);
      process.exit(2);
    }
    polls += 1;
    await sleep(polls <= 4 ? 30_000 : 75_000);
  }
} else {
  const [run] = (await newest(1)).reverse();
  if (!run) throw new Error("这个仓还没有 CI 运行");
  await describe(run);
  process.exit(run.conclusion === "success" ? 0 : 1);
}
