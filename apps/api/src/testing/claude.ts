import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantInput } from "@nexus/sessions";
import type { TestApp } from "./kit.ts";

/**
 * Claude Code 适配器集成测试的公用件（2026-12-02 T-0068，设计 04b「验证」）：假的 Claude Code 的路径和包装、
 * 它的小本子怎么读。只有集成测试（*.integration.test.ts）会 import 它。
 *
 * 规则表要 claude-code 的命令恰好一项（旗标平台自己拼），所以假的 Claude Code 不能照假助手那样
 * `node <脚本>` 两项配——测试现场给它包一层可执行的包装：Windows 是一个 .cmd（只许 ASCII、CRLF），
 * 别的平台是带 shebang 的脚本。包装把平台拼的旗标原样转给脚本，和 npm 给真的 claude 配的垫片同构。
 */

export const FAKE_CLAUDE = join(import.meta.dirname, "fake-claude.ts");

/** 写出包装，回它的路径（当助手的 command 那一项）。 */
export async function writeFakeClaudeWrapper(dir: string): Promise<string> {
  if (process.platform === "win32") {
    const path = join(dir, "fake-claude.cmd");
    const line = `@"${process.execPath}" "${FAKE_CLAUDE}" %*`;
    // 路径里有非 ASCII 的字符时 .cmd 会读坏（cmd 按 936 代码页解析）：这里只管 ASCII 的现场，别的机器上会如实失败。
    if (/[^\x20-\x7e]/.test(line))
      throw new Error("包装 .cmd 只许 ASCII：临时目录或 Node 的路径里有非 ASCII 字符");
    const body = `${line}\r\n`;
    await writeFile(path, body, "latin1");
    return path;
  }
  const path = join(dir, "fake-claude.sh");
  await writeFile(path, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CLAUDE}" "$@"\n`, "utf8");
  await chmod(path, 0o755);
  return path;
}

/**
 * 包装放进自己的临时目录里写，回目录和路径两样；用完把目录删掉（`afterAll` 里）。
 * 2026-12-03 实弹：三个测试文件各写各的、没人删，临时目录里攒下一串 `nexus-claude-wrap-*`。
 */
export async function fakeClaudeWrapperInTempDir(): Promise<{ dir: string; wrapper: string }> {
  const dir = await mkdtemp(join(tmpdir(), "nexus-claude-wrap-"));
  return { dir, wrapper: await writeFakeClaudeWrapper(dir) };
}

/** 一份 claude-code 助手的种子：可执行文件一项 + 它的小本子目录 + 可选的别的环境变量。 */
export function fakeClaudeAssistant(
  wrapper: string,
  notebookDir: string,
  extra: { id?: string; env?: Record<string, string>; model?: string; effort?: string } = {},
): AssistantInput {
  return {
    id: extra.id ?? "claude",
    name: "假的 Claude Code",
    adapter: "claude-code",
    command: [wrapper],
    model: extra.model ?? "",
    effort: extra.effort ?? "",
    env: { FAKE_CLAUDE_DIR: notebookDir, ...extra.env },
  };
}

/** 一个 JSON 行文件，读到此刻为止的整行（最后一行可能还没写完，丢了它）。 */
export async function readJsonl(path: string): Promise<Array<Record<string, unknown>>> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return [];
  }
  const rows: Array<Record<string, unknown>> = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    try {
      rows.push(JSON.parse(trimmed) as Record<string, unknown>);
    } catch {
      // 没写完的最后一行。
    }
  }
  return rows;
}

/** 某个目录（会话的检出、沙盒的工作树）里拉起过的命令行，按拉起次序。 */
export async function launchesIn(notebookDir: string, cwd: string): Promise<string[][]> {
  const rows = await readJsonl(join(notebookDir, "launches.jsonl"));
  return rows
    .filter((row) => row.cwd === cwd)
    .map((row) => (row.argv as string[] | undefined) ?? []);
}

// ---- 打请求、等条件（三个 Claude Code 的集成测试文件共用，省得各抄一遍撑破行数上限）----

export async function waitUntil(
  what: string,
  probe: () => Promise<boolean>,
  onTimeout: () => Promise<string> = async () => "",
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    if (await probe()) return;
    if (performance.now() > deadline) throw new Error(`等不到「${what}」${await onTimeout()}`);
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
}

/**
 * 「人停的收尾走完了」：状态是 stopped、原因是人停的，并且这个会话的 stopped 事件已经发出——它排在收尾序列里、
 * 进程退出之后，到了就是走完了。
 * **不能拿退出码当判据**（2026-12-03 持续集成 #93 实弹：T-0068 合并后 Linux 上三条红，各等了 20 秒）：停止路由先把
 * 状态和原因落库；退出码是收尾序列补的，而「请退」在 Windows 上是经 cmd.exe 的垫片整棵树强杀、退出码是 1，
 * 在 POSIX 上是 SIGTERM——进程被信号结束时 Node 给的退出码是 null，等多久都是 null。
 */
export function stopSettled(
  session: { status?: unknown; lastExit?: { reason?: unknown } | null },
  stopped: ReadonlyArray<{
    subject: string | null;
    payload: { sessionId?: unknown; reason?: unknown };
  }>,
  sessionId: string,
): boolean {
  return (
    session.status === "stopped" &&
    session.lastExit?.reason === "person" &&
    stopped.some((event) => event.subject === sessionId && event.payload.reason === "person")
  );
}

export async function postJson(
  app: TestApp,
  path: string,
  cookie: string,
  body?: unknown,
): Promise<{ status: number; body: any; requestId: string }> {
  const res = await app.app.request(path, {
    method: "POST",
    headers: {
      cookie,
      host: "127.0.0.1:4261",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: text === "" ? undefined : (JSON.parse(text) as unknown),
    requestId: res.headers.get("x-request-id") ?? "",
  };
}

export async function getJson(app: TestApp, path: string, cookie: string): Promise<any> {
  const res = await app.app.request(path, { headers: { cookie, host: "127.0.0.1:4261" } });
  return JSON.parse(await res.text()) as unknown;
}

/** 一个可能永远不回的等待（读流）封个顶。 */
export function withTimeout<T>(work: Promise<T>, timeoutMs: number, what: string): Promise<T> {
  return Promise.race([
    work,
    new Promise<never>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`等不到「${what}」`)), timeoutMs);
      timer.unref?.();
    }),
  ]);
}

/**
 * 盯一个会话的实时流，只取「工作态为假」的 status。
 * 打断收场的时刻只有代理自己报的 turn_end 看得到：打断路由会抢先把库里那一位翻假，等代理报了本轮结束、
 * 监管器再发一条 status，才是真收场。订阅那一刻补的那条（快照）先取走丢掉。
 * 量法先用假的 Claude Code 走一遍（sessions-claude-settle.integration.test.ts），真件实弹才敢用。
 */
export async function idleStatusStream(
  app: TestApp,
  streamUrl: string,
  cookie: string,
): Promise<() => Promise<{ status: string }>> {
  const res = await app.app.request(streamUrl, { headers: { cookie, host: "127.0.0.1:4261" } });
  const reader = res.body?.getReader();
  if (reader === undefined) throw new Error("实时流没有正文");
  const decoder = new TextDecoder();
  let buffer = "";
  const nextIdle = async (): Promise<{ status: string }> => {
    for (;;) {
      const index = buffer.indexOf("\n");
      if (index >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.startsWith("data: ")) continue;
        const data = JSON.parse(line.slice(6)) as { working?: unknown; status?: unknown } | null;
        if (data === null || data.working !== false || typeof data.status !== "string") continue;
        return { status: data.status };
      }
      const chunk = await reader.read();
      if (chunk.done) throw new Error("实时流关了");
      buffer += decoder.decode(chunk.value, { stream: true });
    }
  };
  await nextIdle();
  return nextIdle;
}
