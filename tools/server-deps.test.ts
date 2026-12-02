// 装依赖脚本的纯函数部分（2026-12-02，T-0070 续）：pnpm 按哪些位置找、install.log 的收尾行怎么读。
//   node --test "tools/server-deps.test.ts"
// 真跑 pnpm 的那一段要任务计划的会话，留在真机上验（server-tasks.ts deps）。
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { EXIT_LINE, exitCodeFromLog, findPnpm, pnpmCandidates } from "./server-deps-locate.ts";

test("pnpm 的候选位置：PNPM_HOME、%APPDATA%\\npm、node 旁边；没给的变量不出现在候选里", () => {
  const node = join("C:", "Program Files", "nodejs", "node.exe");
  const candidates = pnpmCandidates(
    { PNPM_HOME: join("C:", "pnpm"), APPDATA: join("C:", "Users", "x", "AppData", "Roaming") },
    node,
  );
  assert.deepEqual(candidates, [
    join("C:", "pnpm", "pnpm.exe"),
    join("C:", "Users", "x", "AppData", "Roaming", "npm", "node_modules", "pnpm", "pnpm.exe"),
    join("C:", "Program Files", "nodejs", "node_modules", "pnpm", "pnpm.exe"),
  ]);
  // 两个变量都没有：只剩 node 旁边那一个。
  assert.deepEqual(pnpmCandidates({}, node), [
    join("C:", "Program Files", "nodejs", "node_modules", "pnpm", "pnpm.exe"),
  ]);
});

test("findPnpm：第一个在的候选；都不在回 undefined", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nexus2-deps-"));
  try {
    const appdata = join(dir, "AppData", "Roaming");
    const byNpm = join(appdata, "npm", "node_modules", "pnpm", "pnpm.exe");
    const node = join(dir, "node", "node.exe");
    assert.equal(await findPnpm({ APPDATA: appdata }, node), undefined);
    await mkdir(dirname(byNpm), { recursive: true });
    await writeFile(byNpm, "");
    assert.equal(await findPnpm({ APPDATA: appdata }, node), byNpm);
    // PNPM_HOME 里有一个就先认它（它排在候选第一位）。
    const home = join(dir, "pnpm-home");
    await mkdir(home, { recursive: true });
    const standalone = join(home, "pnpm.exe");
    await writeFile(standalone, "");
    assert.equal(await findPnpm({ APPDATA: appdata, PNPM_HOME: home }, node), standalone);
    assert.equal(await findPnpm({}, join(dir, "nowhere", "node.exe")), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("install.log 的收尾行：最后一行是 EXIT=<码> 才算跑完；没有、或不是整数，回 undefined", () => {
  assert.equal(EXIT_LINE, "EXIT=");
  assert.equal(exitCodeFromLog("a\nb\nEXIT=0\n"), 0);
  assert.equal(exitCodeFromLog("EXIT=127"), 127);
  assert.equal(exitCodeFromLog("done\nEXIT=1\r\n"), 1);
  assert.equal(exitCodeFromLog("progress 50%"), undefined);
  assert.equal(exitCodeFromLog("EXIT="), undefined);
  assert.equal(exitCodeFromLog("EXIT=abc"), undefined);
  // 收尾行之后还有别的输出：不算跑完（pnpm 的收尾一定是最后一行）。
  assert.equal(exitCodeFromLog("EXIT=0\nlate output"), undefined);
  assert.equal(exitCodeFromLog(""), undefined);
});
