// Step 6 of the project docs walkthrough on its own (2026-12-04): the resume-after-close case moved out of
// project-docs-kit.ts so that file stays under the 400-line ceiling after the CI #121 flake fix landed in it.
// Nothing here decides anything about the page; the kit keeps every shared piece.
import { expect, type BrowserContext, type Page, type Route } from "@playwright/test";
import {
  CHUNK,
  bigFileBytes,
  dropBigFile,
  openDocs,
  panel,
  probeDoc,
  readDoc,
  uploadRow,
} from "./project-docs-kit.ts";
import { watchForMistakes } from "./watch.ts";

/**
 * 第 6 步的全过程（规格 PD-22，设计 10「端到端」第 6 步）：拖一个 20 MiB 的文件，第二片的请求用 page.route 扣住不发，
 * 关掉页面；同一个浏览器上下文开一个新页面再拖它：之后的片请求里没有 offset=0，第一个偏移就是盘上此刻的字节数
 * （第二片可能一个字节都没落，也可能落了一部分——关页面时浏览器掐断在途的请求，服务器落多少算多少，规格 PD-16；
 * 2026-12-03 实弹：扣住的那片漏过去 851,021 字节），之后每片正好 8 MiB，传完下载下来和原文件逐字节相同。
 * page 要已经登录、打开着文档页。
 */
export async function resumeAfterClosing(
  page: Page,
  context: BrowserContext,
  projectId: string,
): Promise<void> {
  const size = 20 * 1024 * 1024;
  const name = "大文件.bin";
  const clean = watchForMistakes(page);
  const held: Route[] = [];
  await page.route("**/docs/uploads/*/chunks?*", (route) => {
    if (
      route
        .request()
        .url()
        .includes(`offset=${String(CHUNK)}`)
    )
      held.push(route);
    else void route.continue();
  });
  await dropBigFile(panel(page), name, size);
  await expect.poll(() => held.length, { timeout: 60_000 }).toBe(1);
  await expect(uploadRow(page, name)).toContainText("已传 40%");
  await page.close();
  for (const route of held) await route.abort().catch(() => undefined);
  clean();

  // 同一个浏览器上下文（cookie 还在）开一个新页面，记下之后每一片请求的偏移。
  const again = await context.newPage();
  const cleanAgain = watchForMistakes(again);
  try {
    const offsets: string[] = [];
    // 每一片浏览器带上的长度：网络那一层才看得到（Playwright 的 headers() 里没有，allHeaders() 里有）。
    const lengths: Array<readonly [offset: string, contentLength: string | undefined]> = [];
    again.on("request", (request) => {
      const match = /\/chunks\?offset=(\d+)/.exec(request.url());
      const offset = match?.[1];
      if (offset === undefined) return;
      offsets.push(offset);
      void request.allHeaders().then((headers) => {
        lengths.push([offset, headers["content-length"]]);
      });
    });
    // 断点就是盘上此刻的字节数，不预设数。
    // 但关页面后服务端还在收尾在途分片的正文（2026-12-04 CI #121 偶发实弹：探完之后盘上又多落了
    // 320406/190464 字节，续传第一片的偏移按真实字节数走、比这份快照大）——先探到稳定
    // （隔 250ms 两次一致）再定快照；产品行为没错，错的是测试拿了张还在变的快照。
    let landed = await probeDoc(again, projectId, name);
    for (let attempt = 0; attempt < 20; attempt++) {
      await again.waitForTimeout(250);
      const next = await probeDoc(again, projectId, name);
      if (next === landed) break;
      landed = next;
    }
    expect(landed).toBeGreaterThanOrEqual(CHUNK);
    expect(landed).toBeLessThan(size);
    await openDocs(again, projectId);
    await dropBigFile(panel(again), name, size);
    await expect(uploadRow(again, name)).toContainText("完成", { timeout: 120_000 });
    expect(offsets).not.toContain("0");
    expect(offsets[0]).toBe(String(landed));
    for (let index = 1; index < offsets.length; index++)
      expect(Number(offsets[index]) - Number(offsets[index - 1])).toBe(CHUNK);
    expect(await readDoc(again, projectId, name)).toEqual(Buffer.from(bigFileBytes(size)));
    // 每一片都带着自己的长度（等于这一片的字节数），不是分块传输（设计 10「复核之后」N-1；2026-12-04 审查 D-04）。
    await expect.poll(() => lengths.length).toBe(offsets.length);
    for (const [offset, contentLength] of lengths)
      expect(contentLength).toBe(String(Math.min(CHUNK, size - Number(offset))));
  } finally {
    cleanAgain();
    await again.close();
  }
}
