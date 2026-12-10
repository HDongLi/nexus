// Helpers for the assistants spec (2026-12-02, T-0069): the locators, registering an assistant the way a
// person does (the page's own dialog), and a read through the page's own origin. They live in their own
// file for the same reason as servers-kit.ts (the 400-line ceiling on the spec); nothing here decides anything.
import { join } from "node:path";
import { expect, type APIRequestContext, type Locator, type Page } from "@playwright/test";

/**
 * The in-repo fake assistant (spec A-27), the same file playwright.config.ts seeds the backend with:
 * Node 24 runs a .ts directly. The spec registers it a second time under its own name, so the seeded
 * assistants are only ever read (parallel isolation: other spec files depend on them).
 */
export const fakeAssistantPath = join(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "modules",
  "sessions",
  "testing",
  "fake-assistant.ts",
);

export const settingsNav = (page: Page): Locator =>
  page.getByRole("link", { name: "设置", exact: true });

export const list = (page: Page): Locator => page.getByRole("list", { name: "助手清单" });

/**
 * An assistant's row, found by its name. The name has to match a whole element: a probe result that
 * happens to contain the same characters is not the row's name.
 */
export function rowOf(page: Page, name: string): Locator {
  return list(page)
    .locator("li")
    .filter({ has: page.getByText(name, { exact: true }) });
}

/** The panel header's「登记助手」. An empty list offers a second one in its place-holder; take the first. */
export const registerButton = (page: Page): Locator =>
  page.getByRole("button", { name: "登记助手" }).first();

/** Open the settings page and wait for its heading (the first load compiles the page and is the slowest). */
export async function openSettings(page: Page): Promise<void> {
  await page.goto("/settings");
  await expect(page.getByRole("heading", { level: 1, name: "设置" })).toBeVisible({
    timeout: 15_000,
  });
}

export interface AssistantForm {
  name: string;
  adapter?: "ndjson" | "claude-code" | "openhands";
  executable?: string;
  args?: string;
  model?: string;
  effort?: string;
  skills?: string;
  envNames?: string;
  env?: string;
}

/** Fills the fields that are given; the others are left as the dialog opened with. */
export async function fillAssistantForm(dialog: Locator, form: AssistantForm): Promise<void> {
  if (form.adapter !== undefined) {
    await dialog.getByLabel("种类", { exact: true }).selectOption(form.adapter);
  }
  const text = async (label: string, value: string | undefined): Promise<void> => {
    if (value !== undefined) await dialog.getByLabel(label, { exact: true }).fill(value);
  };
  await text("名字", form.name);
  await text("可执行文件", form.executable);
  await text("固定参数", form.args);
  await text("模型", form.model);
  await text("用力程度", form.effort);
  await text("技能白名单", form.skills);
  await text("按名字透传", form.envNames);
  await text("固定值", form.env);
}

/** Register an assistant the way an administrator does: the button, the dialog,「登记」, wait for it to close. */
export async function registerAssistant(page: Page, form: AssistantForm): Promise<void> {
  await registerButton(page).click();
  const dialog = page.getByRole("dialog", { name: "登记助手" });
  await expect(dialog).toBeVisible();
  await fillAssistantForm(dialog, form);
  await dialog.getByRole("button", { name: "登记", exact: true }).click();
  await expect(dialog).toBeHidden({ timeout: 15_000 });
}

/** What the page needs to know about one assistant config (the admin list has thirteen keys). */
export interface AssistantRow {
  id: string;
  name: string;
  adapter: "ndjson" | "claude-code" | "openhands";
  isDefault: boolean;
  available: boolean;
}

/** Ask the API for the administrator's config list: the same origin the page itself reads through. */
export async function readConfigs(page: Page): Promise<AssistantRow[]> {
  const response = await page.request.get("/api/v1/assistants/config");
  expect(response.status()).toBe(200);
  return ((await response.json()) as { assistants: AssistantRow[] }).assistants;
}

/** What the spec created and has to put back (parallel isolation: other spec files depend on the shared state). */
export interface Created {
  /** Ids of the assistants the spec registered. */
  assistants: string[];
  /** The assistant that was the default when the spec came in. */
  originalDefaultId: string;
  /** The project and the chat session the spec created for the "in use" step. */
  project?: { id: string; sessionId: string };
}

/**
 * Put the shared state back (2026-12-02, after CI round 86 went red on the mainline). The default goes back
 * first — deleting the default would leave the platform with none, and other specs could not start sessions.
 * Then the session is archived (an assistant still used by a session cannot be deleted), then the assistants
 * and the project are removed. Every step tolerates "already gone", and the end is checked rather than assumed:
 * none of the spec's assistants is left and the default is the one it was on the way in.
 */
export async function restoreSharedState(
  request: APIRequestContext,
  mine: Created,
  note: (text: string) => void,
): Promise<void> {
  type Listed = { id: string; isDefault: boolean };
  const readList = async (): Promise<Listed[]> =>
    ((await (await request.get("/api/v1/assistants/config")).json()) as { assistants: Listed[] })
      .assistants;
  const before = await readList();
  if (
    mine.originalDefaultId !== "" &&
    before.some((item) => item.isDefault && item.id !== mine.originalDefaultId)
  ) {
    const back = await request.patch(`/api/v1/assistants/${mine.originalDefaultId}`, {
      data: { isDefault: true },
    });
    note(`默认设回 ${mine.originalDefaultId}：${String(back.status())}`);
  }
  if (mine.project !== undefined) {
    const archived = await request.delete(
      `/api/v1/projects/${mine.project.id}/sessions/${mine.project.sessionId}`,
    );
    note(`收起会话：${String(archived.status())}`);
  }
  for (const id of mine.assistants) {
    const removed = await request.delete(`/api/v1/assistants/${id}`);
    note(`删助手 ${id}：${String(removed.status())}`);
  }
  if (mine.project !== undefined) {
    const removed = await request.delete(`/api/v1/projects/${mine.project.id}`);
    note(`删工程：${String(removed.status())}`);
  }
  const after = await readList();
  expect(after.filter((item) => mine.assistants.includes(item.id))).toEqual([]);
  if (mine.originalDefaultId !== "")
    expect(after.find((item) => item.isDefault)?.id).toBe(mine.originalDefaultId);
}
