// Walkthrough steps that each pin one finding of the page review (review-12b-inspection-page.md, follow-up to
// T-0096, 2026-12-03): the self-test button stays locked while a save is in flight (D-02); the server's sentence under a
// field goes away once the field is put right (D-03); the gate's confirm state follows the gate when it was closed
// elsewhere (D-05). They live in their own file for the 400-line ceiling on the spec and on inspection-kit.ts
// (the same reason as servers-kit.ts's expectNoAdmin). Every step is assertions on top of the page's own behaviour;
// nothing here decides anything.
import { expect, type Page } from "@playwright/test";
import {
  CONFIG_ROUTE,
  closeGate,
  closeGateArmed,
  closeGateElsewhere,
  holdRoute,
  openGate,
  panel,
  saveButton,
  selftestButton,
  statusLine,
  timeoutField,
  urlField,
  type InspectionStatus,
} from "./inspection-kit.ts";

const SELFTEST_PASSED = "自检通过：假密钥已脱敏";
const URL_RULE = "地址要是 http 或 https 开头的完整地址，不带账号口令、查询串和 #";
const TIMEOUT_RULE = "超时要在 100 到 30000 毫秒之间";
const CONSEQUENCE = "关了之后，发给代理的消息不再脱敏。";

/**
 * D-02：保存在途时自检按钮也锁着——点不动，上一次的结果不清；保存落定之后又能点，结果还在。
 * 前提：栏里已经有一次「自检通过」的结果（上一步刚跑过）。保存的那一下把超时存成 8000，收尾会还原。
 */
export async function expectSelftestLockedWhileSaving(page: Page): Promise<void> {
  await holdRoute(page, CONFIG_ROUTE, 1200);
  await timeoutField(page).fill("8000");
  await saveButton(page).click();
  await expect(selftestButton(page)).toBeDisabled();
  await expect(panel(page).getByText(SELFTEST_PASSED)).toBeVisible();
  // 拖住的那一下自己放行（holdRoute 只拖头一次）；保存落定之后锁全开。
  await expect(saveButton(page)).toBeDisabled({ timeout: 15_000 });
  await expect(selftestButton(page)).toBeEnabled();
  await expect(panel(page).getByText(SELFTEST_PASSED)).toBeVisible();
}

/**
 * D-03：服务器说的那句红字，人改对之后就撤。前提：地址框里是刚被服务器拒了的 `ftp://x`，红字还在。
 * 地址改回现状，红字就走；越界的超时也一样——改回现状之后那句没了、保存点不动。
 */
export async function expectFieldNotesClearOnEdit(
  page: Page,
  current: InspectionStatus["config"],
): Promise<void> {
  await urlField(page).fill(current.model.url);
  await expect(panel(page).getByText(URL_RULE)).toHaveCount(0);
  await expect(urlField(page)).not.toHaveAttribute("aria-invalid", "true");
  await timeoutField(page).fill("50");
  await saveButton(page).click();
  await expect(panel(page).getByText(TIMEOUT_RULE)).toBeVisible({ timeout: 15_000 });
  await timeoutField(page).fill(String(current.model.timeoutMs));
  await expect(panel(page).getByText(TIMEOUT_RULE)).toHaveCount(0);
  await expect(saveButton(page)).toBeDisabled();
}

/**
 * D-05：关闸的确认态跟着现状走。前提：「关闸」正处在确认态（后果那一句常显）。
 * 闸在别处被关掉之后页面要自己知道：自检成了会立刻重取状态，不等下一拍轮询——这样「闸已关」一定落在这 8 秒的
 * 窗口里。那时「关闸」被「开闸」替掉，后果那一句也要收起；4 秒内没收起就是没收对（没有这一处修正，它会一直
 * 挂到窗口过去，甚至挂到下一次进确认态）。
 * 闸开回来之后、再点「关闸」之前也要是收着的（审查 T-0104 复核 R-05，2026-12-04）：只钉上一句的话，「闸关着时把确认态
 * 翻回去」那一行去掉、只留画不画的守卫，走查照样绿——按钮是重新挂上的平时态，确认态却还留着，闸一开那一句又冒出来。
 * 收尾重新进入确认态，走查接着走「过 8 秒再点不算确认」。
 */
export async function expectConfirmFollowsGateClosedElsewhere(page: Page): Promise<void> {
  const consequence = panel(page).getByText(CONSEQUENCE);
  await closeGateElsewhere(page);
  await selftestButton(page).click();
  await expect(openGate(page)).toBeVisible({ timeout: 5000 });
  await expect(consequence).toHaveCount(0, { timeout: 4000 });
  await openGate(page).click();
  await expect(statusLine(page).getByText("闸：开", { exact: true })).toBeVisible({
    timeout: 15_000,
  });
  await expect(consequence).toHaveCount(0);
  await closeGate(page).click();
  await expect(closeGateArmed(page)).toBeVisible();
  await expect(consequence).toBeVisible();
}
