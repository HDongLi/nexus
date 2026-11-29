// Screenshots for a person to look at. Only when E2E_SHOTS_DIR is set (a reviewer's run); a normal
// run, local or CI, leaves no files behind.
// 2026-11-30 (T-0050): moved here from queue-kit.ts, which keeps re-exporting it, when the servers
// spec needed it too. Nothing here decides anything.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";

export async function shot(page: Page, name: string): Promise<void> {
  const dir = process.env.E2E_SHOTS_DIR;
  if (dir === undefined || dir === "") return;
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: join(dir, `${name}.png`), fullPage: true });
}
