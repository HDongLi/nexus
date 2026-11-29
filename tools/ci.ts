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

async function get<T>(path: string): Promise<T> {
  const res = await fetch(`${API}/repos/${repo()}${path}`, {
    headers: { "user-agent": "nexus-tools-ci" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok)
    throw new Error(
      `${path} → HTTP ${res.status}${res.status === 403 ? "（匿名额度用完或需要权限，一小时后再试）" : ""}`,
    );
  return (await res.json()) as T;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const short = (name: string): string => name.replace("Run node tools/gates/", "");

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
      console.log(
        `      · ${a.path.split("/").pop()}:${a.start_line} ${(a.message.split("\n").at(0) ?? "").slice(0, 220)}`,
      );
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
  for (;;) {
    const run = (await newest(5)).find((r) => r.head_sha.startsWith(sha));
    if (run?.status === "completed") {
      await describe(run);
      process.exit(run.conclusion === "success" ? 0 : 1);
    }
    if (Date.now() > deadline) {
      console.log(`等了 30 分钟，${sha.slice(0, 7)} 的 CI 还没有结论`);
      process.exit(2);
    }
    console.log(
      run ? `run #${run.run_number} ${run.status}…` : `${sha.slice(0, 7)} 还没有触发 run…`,
    );
    await sleep(45_000);
  }
} else {
  const [run] = (await newest(1)).reverse();
  if (!run) throw new Error("这个仓还没有 CI 运行");
  await describe(run);
  process.exit(run.conclusion === "success" ? 0 : 1);
}
