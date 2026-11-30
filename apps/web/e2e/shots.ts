// Screenshots for a person to look at. Only when E2E_SHOTS_DIR is set (a reviewer's run); a normal
// run, local or CI, leaves no files behind.
// 2026-11-30 (T-0050): moved here from queue-kit.ts, which keeps re-exporting it, when the servers
// spec needed it too. Nothing here decides anything.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";

/**
 * 2026-11-30 (T-0053 截图实弹)：截之前把过渡和动画收掉——按钮换色有 150 毫秒的过渡，刚点完就截，
 * 两步确认进入确认态的那一下截到的是走到一半的浅色；有限的动画直接走到收尾，无限的（在走那一点的脉动）
 * 回到起点。只为截图，不改页面。
 */
export async function shot(page: Page, name: string): Promise<void> {
  const dir = process.env.E2E_SHOTS_DIR;
  if (dir === undefined || dir === "") return;
  mkdirSync(dir, { recursive: true });
  await page.screenshot({
    path: join(dir, `${name}.png`),
    fullPage: true,
    animations: "disabled",
  });
}

/** 页面上的哪一块单独截一张（一张服务器卡）：整块滚进视口再截，过渡和动画同上收掉（2026-11-30 T-0053）。 */
export async function shotOf(target: Locator, name: string): Promise<void> {
  const dir = process.env.E2E_SHOTS_DIR;
  if (dir === undefined || dir === "") return;
  mkdirSync(dir, { recursive: true });
  await target.scrollIntoViewIfNeeded();
  await target.screenshot({ path: join(dir, `${name}.png`), animations: "disabled" });
}
