// The data jobs spec's longer passages (2026-12-04 T-0090), split off for the 400-line ceiling on data-jobs.spec.ts:
// the interrupted-then-resumed download over raw HTTP, the narrow-window check, and the empty-state case.
import { rmSync } from "node:fs";
import { expect, type Page } from "@playwright/test";
import { expectFitsHorizontally } from "./servers-kit.ts";
import {
  jobRow,
  openData,
  openPanel,
  readJobs,
  settledPanel,
  stagedFile,
  stageOf,
  uploadWhole,
} from "./data-jobs-kit.ts";

/**
 * 「拖到一半断开再用 Range 接着取」（规格 DJ-31、DJ-81 第 3 步，设计 09「端到端」：小抄用原始 HTTP 演断和续）：
 * 经页面自己的源、带真 cookie 直接打取件那条路由——先整个取一遍对字节；再只要前一半（演「拖到一半断开」），
 * 拿 206 和 Content-Range；再从断点 `bytes=<断点>-` 接着取剩下的，两段拼起来和成品逐字节相同；起点超出文件是 416。
 * 顺带核对两个头：Accept-Ranges 是 bytes，文件名两种写法都在（中文名留得住，规格 DJ-32）。
 */
export async function resumeWithRange(
  page: Page,
  jobId: string,
  filename: string,
  artifact: Buffer,
): Promise<void> {
  const origin = new URL(page.url()).origin;
  const cookie = (await page.context().cookies())
    .map((item) => `${item.name}=${item.value}`)
    .join("; ");
  const url = `${origin}/api/v1/data-jobs/${jobId}/download`;
  const get = (headers: Record<string, string>): Promise<Response> =>
    fetch(url, { headers: { cookie, ...headers } });

  const whole = await get({});
  expect(whole.status).toBe(200);
  expect(whole.headers.get("accept-ranges")).toBe("bytes");
  const disposition = whole.headers.get("content-disposition") ?? "";
  expect(disposition).toContain("attachment;");
  expect(disposition).toContain(`filename*=UTF-8''${encodeURIComponent(filename)}`);
  expect(Buffer.from(await whole.arrayBuffer()).equals(artifact)).toBe(true);

  const half = Math.floor(artifact.length / 2);
  const first = await get({ range: `bytes=0-${String(half - 1)}` });
  expect(first.status).toBe(206);
  expect(first.headers.get("content-range")).toBe(
    `bytes 0-${String(half - 1)}/${String(artifact.length)}`,
  );
  const head = Buffer.from(await first.arrayBuffer());
  expect(head.equals(artifact.subarray(0, half))).toBe(true);

  const rest = await get({ range: `bytes=${String(half)}-` });
  expect(rest.status).toBe(206);
  expect(rest.headers.get("content-range")).toBe(
    `bytes ${String(half)}-${String(artifact.length - 1)}/${String(artifact.length)}`,
  );
  const tail = Buffer.from(await rest.arrayBuffer());
  expect(Buffer.concat([head, tail]).equals(artifact)).toBe(true);

  const beyond = await get({ range: `bytes=${String(artifact.length + 1)}-` });
  expect(beyond.status).toBe(416);
  expect(((await beyond.json()) as { error: { code: string } }).error.code).toBe(
    "data_jobs_range_not_satisfiable",
  );
}

/**
 * 窄窗口（768 像素以下，ADR 0004；任务卡验收第 3 条）：一行折成一列——动作掉到文件名下面；宽窗口动作和文件名同一行。
 * 断言量的是位置（AGENTS.md「今天踩过的坑」：慢机器上过渡动画没走完时用 expect.poll 量），不靠截图。
 */
export async function walkthroughNarrow(page: Page, filename: string): Promise<void> {
  const row = jobRow(page, filename);
  const name = row.getByText(filename, { exact: true });
  const action = row.getByRole("button").first();
  await page.setViewportSize({ width: 600, height: 900 });
  await expect(row).toBeVisible();
  await expectFitsHorizontally(page);
  await expect
    .poll(
      async () => {
        const [nameBox, actionBox] = await Promise.all([name.boundingBox(), action.boundingBox()]);
        if (nameBox === null || actionBox === null) return Number.NaN;
        return actionBox.y - (nameBox.y + nameBox.height);
      },
      { timeout: 10_000 },
    )
    .toBeGreaterThanOrEqual(0);
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect
    .poll(
      async () => {
        const [nameBox, actionBox] = await Promise.all([name.boundingBox(), action.boundingBox()]);
        if (nameBox === null || actionBox === null) return Number.NaN;
        return actionBox.x - (nameBox.x + nameBox.width);
      },
      { timeout: 10_000 },
    )
    .toBeGreaterThanOrEqual(0);
}

/**
 * 还没有工单的工程（任务卡验收第 1 条的两种空态之一）：自己建一个工程，打开数据页，两块如实说空；删掉工程。
 * 给 page 已登录。
 */
export async function emptyCase(page: Page, stamp: string): Promise<void> {
  const made = await page.request.post("/api/v1/projects", {
    data: { slug: `e2e-data-empty-${stamp}`, displayName: "还没有数据的工程" },
  });
  expect(made.status()).toBe(201);
  const projectId = ((await made.json()) as { project: { id: string } }).project.id;
  try {
    await openData(page, projectId);
    await expect(openPanel(page)).toContainText(
      "还没有数据工单。在工程的网页里上传或请求导出，这里会出现第一条。",
    );
    await expect(settledPanel(page)).toContainText("最近没有收场的数据工单。");
    await expect(page.getByRole("list", { name: "在途的数据工单" })).toHaveCount(0);
  } finally {
    await page.request.delete(`/api/v1/projects/${projectId}`);
  }
}

/** 这一行此刻在清单里的那条（接口说的）：第 5 步之后要按编号去暂存盘上删文件。 */
export async function jobNamed(page: Page, filename: string): Promise<string> {
  const found = (await readJobs(page, stageOf().projectId)).find(
    (row) => row.filename === filename,
  );
  if (found === undefined) throw new Error(`清单里没有「${filename}」`);
  return found.id;
}

/** 第 4 步：挂住前一条在跑后取消排队的工单，核验工程未被调用且在跑无取消、已取消无重试（2026-12-12 拆出守 ≤300 行）。 */
export async function walkthroughCancelQueued(page: Page, site: Page): Promise<void> {
  const the = stageOf;
  the().site.set("ingest", { hang: true });
  await uploadWhole(site, "挡路的.bin", Buffer.from("blocker"));
  await page.bringToFront();
  await expect(jobRow(page, "挡路的.bin")).toContainText("在跑", { timeout: 15_000 });
  await expect
    .poll(
      () =>
        the()
          .site.calls.filter((item) => item.kind === "ingest")
          .at(-1)?.body,
    )
    .toMatchObject({ filename: "挡路的.bin" });
  const callsBefore = the().site.count("ingest");
  await site.bringToFront();
  await uploadWhole(site, "要取消的.bin", Buffer.from("cancel me"));
  await page.bringToFront();
  const queued = jobRow(page, "要取消的.bin");
  await expect(queued).toContainText("排队", { timeout: 15_000 });
  await queued.getByRole("button", { name: "取消 要取消的.bin" }).click();
  await expect(queued).toContainText("已取消", { timeout: 10_000 });
  await expect(settledPanel(page).locator("li").filter({ hasText: "要取消的.bin" })).toBeVisible();
  expect(the().site.count("ingest")).toBe(callsBefore);
  expect(the().site.calls.some((item) => item.staged?.toString("utf8") === "cancel me")).toBe(
    false,
  );
  await expect(jobRow(page, "挡路的.bin").getByRole("button", { name: /^取消/ })).toHaveCount(0);
  await expect(queued.getByRole("button", { name: "重试 要取消的.bin" })).toHaveCount(0);
  the().site.release("ingest");
  await expect(jobRow(page, "挡路的.bin")).toContainText("完成", { timeout: 15_000 });
}

/** 第 5 步：让工程导入接口回 500 见失败原因，再挡住通道点击重试验「又排队 → 完成」（2026-12-12 拆出守 ≤300 行）。 */
export async function walkthroughRetrySuccess(page: Page, site: Page): Promise<void> {
  const the = stageOf;
  the().site.set("ingest", { status: 500 });
  await uploadWhole(site, "会失败的.bin", Buffer.from("will fail"));
  await page.bringToFront();
  const failed = jobRow(page, "会失败的.bin");
  await expect(failed).toContainText("失败", { timeout: 15_000 });
  await expect(failed).toContainText("工程的导入接口回应了 HTTP 500");
  the().site.set("ingest", { hang: true });
  await site.bringToFront();
  await uploadWhole(site, "再挡一路.bin", Buffer.from("blocker again"));
  await page.bringToFront();
  await expect(jobRow(page, "再挡一路.bin")).toContainText("在跑", { timeout: 15_000 });
  await expect
    .poll(
      () =>
        the()
          .site.calls.filter((item) => item.kind === "ingest")
          .at(-1)?.body,
    )
    .toMatchObject({ filename: "再挡一路.bin" });
  await failed.getByRole("button", { name: "重试 会失败的.bin" }).click();
  await expect(failed).toContainText("排队", { timeout: 5_000 });
  await expect(failed).toContainText("第 2 次");
  await expect(failed).not.toContainText("HTTP 500");
  the().site.set("ingest", { status: 200 });
  the().site.release("ingest");
  await expect(failed).toContainText("完成", { timeout: 15_000 });
  await expect(jobRow(page, "再挡一路.bin")).toContainText("完成", { timeout: 15_000 });
}

/** 第 5b 步：删掉暂存盘文件后点重试被拒，按钮禁用且常显提示（规格 DJ-78）。 */
export async function walkthroughStagingGone(page: Page, site: Page): Promise<void> {
  const the = stageOf;
  the().site.set("ingest", { status: 500 });
  await uploadWhole(site, "暂存没了.bin", Buffer.from("lost staging"));
  await page.bringToFront();
  const row = jobRow(page, "暂存没了.bin");
  await expect(row).toContainText("失败", { timeout: 15_000 });
  const jobId = await jobNamed(page, "暂存没了.bin");
  rmSync(stagedFile(jobId, "暂存没了.bin"));
  the().site.set("ingest", { status: 200 });
  await row.getByRole("button", { name: "重试 暂存没了.bin" }).click();
  await expect(row).toContainText("暂存已清理", { timeout: 10_000 });
  await expect(row).toContainText("暂存已清理，请重新上传");
  await expect(row.getByRole("button", { name: "重试 暂存没了.bin" })).toBeDisabled();
  await expect(row).toContainText("失败");
}
