// Helpers for the receipts inbox spec (2026-12-06, T-0098, design 13「端到端」, spec A-80..A-90).
import { expect, type Locator, type Page } from "@playwright/test";
import { createSandbox, openSessionsPage, send } from "./sessions-kit.ts";

export const receiptsNav = (page: Page): Locator =>
  page.getByRole("navigation", { name: "主导航" }).getByRole("link", { name: /^回执/ });

export const userColumn = (page: Page): Locator => page.getByRole("region", { name: "完工报告" });
export const platformColumn = (page: Page): Locator =>
  page.getByRole("region", { name: "给平台的" });

export async function openReceipts(page: Page): Promise<void> {
  await page.goto("/receipts");
  await expect(page.getByRole("heading", { level: 1, name: "回执" })).toBeVisible({
    timeout: 15_000,
  });
}

/** 读出接口里某个受众此刻的回执条数（页面自己的源），用来确认假助手确实把回执交上去了。 */
export async function countReceipts(
  page: Page,
  audience: "user" | "platform",
  projectId: string,
): Promise<number> {
  const response = await page.request.get(
    `/api/v1/receipts?audience=${audience}&projectId=${projectId}&after=0`,
  );
  expect(response.status()).toBe(200);
  return ((await response.json()) as { receipts: unknown[] }).receipts.length;
}

/**
 * 经界面在指定工程里开一个沙盒并给它发带暗号的话，等到这份回执在接口里落库。
 * 假助手在任务模式下认 FAKE_TEXT、FAKE_BLOCKED、FAKE_ASK、FAKE_PLATFORM 等暗号（T-0097）。
 */
export async function submitFakeReceipt(
  page: Page,
  projectDisplayName: string,
  sandboxTask: string,
  message: string,
  audience: "user" | "platform",
): Promise<string> {
  const projectId = await openSessionsPage(page, projectDisplayName);
  const before = await countReceipts(page, audience, projectId);
  await createSandbox(page, sandboxTask);
  // 点刚建的沙盒会话，发带暗号的话。
  await page
    .getByRole("list", { name: "会话清单" })
    .getByRole("button", { name: new RegExp(sandboxTask) })
    .click();
  await send(page, message);
  await expect
    .poll(() => countReceipts(page, audience, projectId), {
      timeout: 30_000,
      intervals: [500],
    })
    .toBeGreaterThan(before);
  return projectId;
}

/** 废弃指定任务名的沙盒（释放每工程 2 个的沙盒配额，同时让这条回执验证「沙盒已废弃」文案）。 */
export async function discardSandboxByTask(
  page: Page,
  projectId: string,
  task: string,
): Promise<void> {
  const res = await page.request.get(`/api/v1/projects/${projectId}/sandboxes`);
  expect(res.status()).toBe(200);
  const sbs = ((await res.json()) as { sandboxes: Array<{ id: string; task: string }> }).sandboxes;
  const target = sbs.find((s) => s.task === task);
  if (target === undefined) throw new Error(`找不到任务名为「${task}」的沙盒`);
  const discarded = await page.request.post(
    `/api/v1/projects/${projectId}/sandboxes/${target.id}/discard`,
    { data: { force: true } },
  );
  expect(discarded.status()).toBe(200);
}

/** 管理员经接口建一个能看见指定工程的普通账号（不碰 e2e_other）。 */
export async function ensureColleague(
  page: Page,
  username: string,
  password: string,
  groupName: string,
  projectId: string,
): Promise<void> {
  const usersRes = await page.request.get("/api/v1/users");
  expect(usersRes.status()).toBe(200);
  const existing = (
    (await usersRes.json()) as { accounts: Array<{ id: string; username: string }> }
  ).accounts.find((a) => a.username === username);
  let userId = existing?.id;
  if (userId === undefined) {
    const made = await page.request.post("/api/v1/users", {
      data: { username, displayName: username, password, isAdmin: false },
    });
    expect(made.status()).toBe(201);
    userId = ((await made.json()) as { account: { id: string } }).account.id;
  }
  const groupsRes = await page.request.get("/api/v1/groups");
  expect(groupsRes.status()).toBe(200);
  const existingGroup = (
    (await groupsRes.json()) as { groups: Array<{ id: string; name: string }> }
  ).groups.find((g) => g.name === groupName);
  let groupId = existingGroup?.id;
  if (groupId === undefined) {
    const made = await page.request.post("/api/v1/groups", { data: { name: groupName } });
    expect(made.status()).toBe(201);
    groupId = ((await made.json()) as { group: { id: string } }).group.id;
  }
  expect(
    (
      await page.request.put(`/api/v1/groups/${groupId}/members`, { data: { userIds: [userId] } })
    ).status(),
  ).toBe(200);
  expect(
    (
      await page.request.put(`/api/v1/groups/${groupId}/projects`, {
        data: { projectIds: [projectId] },
      })
    ).status(),
  ).toBe(200);
}
