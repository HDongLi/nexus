// Helpers for the data-map spec (2026-12-06, T-0098, design 13「端到端」):
// locators, writing the fake data server's worldFile (<DATA_DIR>/data-map/fake-data.json),
// creating a data declaration JSON, and creating a custom colleague account + group visibility.
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, type Locator, type Page } from "@playwright/test";

const dataDir = process.env.E2E_DATA_DIR ?? join(tmpdir(), "nexus-e2e");

/** 假数据服务器每次命令之前重读的编排文件（apps/api/src/data-map-module.ts）。 */
export const fakeDataWorldFile = join(dataDir, "data-map", "fake-data.json");

export interface FakeDataWorld {
  hosts?: Record<
    string,
    Record<
      string,
      {
        paths?: Record<
          string,
          {
            state?: "present" | "missing" | "unreadable";
            reason?: "permission" | "other";
            isDir?: boolean;
            size?: number;
            modifiedAt?: number | string;
            sidecars?: {
              wal?: { size: number; modifiedAt?: number | string } | null;
              shm?: { size: number; modifiedAt?: number | string } | null;
              journal?: { size: number; modifiedAt?: number | string } | null;
            };
          }
        >;
        top?: Array<{
          name: string;
          sizeBytes?: number;
          unreadable?: boolean;
          symlink?: boolean;
          file?: boolean;
        }>;
        current?: boolean;
      }
    >
  >;
  script?: Array<{
    host?: string;
    script?: "measure" | "audit";
    outcome:
      | "ok"
      | "fail"
      | "timeout"
      | "hang"
      | "unreachable"
      | "auth_rejected"
      | "host_unknown"
      | "host_key_mismatch";
    times?: number;
  }>;
}

/** 改假数据服务器的编排文件；传 null 删掉文件回到全缺省。 */
export async function setFakeDataWorld(world: FakeDataWorld | null): Promise<void> {
  if (world === null) {
    await rm(fakeDataWorldFile, { force: true }).catch(() => undefined);
    return;
  }
  await mkdir(dirname(fakeDataWorldFile), { recursive: true });
  await writeFile(fakeDataWorldFile, JSON.stringify(world), "utf8");
}

/** 构造一份合法的 nexus.data.json 内容。 */
export function dataDeclaration(
  paths: ReadonlyArray<{ path: string; kind: "file" | "dir"; note: string }>,
): string {
  return JSON.stringify({ paths }, null, 2);
}

export const dataMapNav = (page: Page): Locator =>
  page.getByRole("link", { name: "数据地图", exact: true });

export const remeasureButton = (page: Page): Locator =>
  page.getByRole("button", { name: "重新量", exact: true });

export async function openDataMap(page: Page): Promise<void> {
  await page.goto("/data-map");
  await expect(page.getByRole("heading", { level: 1, name: "数据地图" })).toBeVisible({
    timeout: 15_000,
  });
}

/** 数据地图里某个工程的卡（Panel 设了 aria-label=显示名）。 */
export const projectCard = (page: Page, projectTitle: string): Locator =>
  page.getByRole("region", { name: projectTitle });

/** 某张工程卡里某台服务器的落点块。 */
export const locationBlockOf = (page: Page, projectTitle: string, serverName: string): Locator =>
  projectCard(page, projectTitle)
    .getByRole("list", { name: `${projectTitle}的落点` })
    .locator("> li")
    .filter({ has: page.getByText(serverName, { exact: true }) });

/**
 * 管理员经接口创建一个普通账号并拉进只看得见指定工程的组；另建一个不含该账号的组认领指定服务器
 * （规格 RL-15：服务器被某个组认领后，只有那个组的成员和管理员看得见；没被任何组认领时人人看得见）。
 */
export async function ensureProjectOnlyColleague(
  page: Page,
  username: string,
  password: string,
  groupName: string,
  projectId: string,
  hiddenServerId: string,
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

  const ensureGroup = async (name: string): Promise<string> => {
    const groupsRes = await page.request.get("/api/v1/groups");
    expect(groupsRes.status()).toBe(200);
    const found = (
      (await groupsRes.json()) as { groups: Array<{ id: string; name: string }> }
    ).groups.find((g) => g.name === name);
    if (found !== undefined) return found.id;
    const made = await page.request.post("/api/v1/groups", { data: { name } });
    expect(made.status()).toBe(201);
    return ((await made.json()) as { group: { id: string } }).group.id;
  };

  const groupId = await ensureGroup(groupName);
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
  expect(
    (
      await page.request.put(`/api/v1/groups/${groupId}/servers`, { data: { serverIds: [] } })
    ).status(),
  ).toBe(200);

  // 另一个空组认领 hiddenServerId，让非管理员的 viewer 看不见这台服务器。
  const ownerGroupId = await ensureGroup(`${groupName}-srv`);
  expect(
    (
      await page.request.put(`/api/v1/groups/${ownerGroupId}/servers`, {
        data: { serverIds: [hiddenServerId] },
      })
    ).status(),
  ).toBe(200);
}
