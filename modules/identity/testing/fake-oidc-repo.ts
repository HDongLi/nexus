import type { Executor } from "@nexus/db";
import type {
  NewOidcLink,
  NewOidcState,
  OidcLinkRecord,
  OidcRepo,
  OidcStateRecord,
} from "../repo-oidc.ts";
import type { GroupMemberRecord, UserRecord } from "../repo.ts";

/**
 * OIDC 状态票与外部身份绑定的内存替身（从 fake.ts 拆出，守住单文件 ≤ 400 行）。
 * 语义照 repo-oidc.ts 的 SQL 写：有界驱逐、原子核销、组并集、按最近登录降序。
 */

export interface OidcFakeState {
  users: UserRecord[];
  members: GroupMemberRecord[];
  oidcLinks: OidcLinkRecord[];
  oidcStates: OidcStateRecord[];
}

export function fakeOidcRepo(state: OidcFakeState): OidcRepo {
  return {
    async saveState(_ex: Executor, row: NewOidcState, now: Date, maxStates: number) {
      state.oidcStates = state.oidcStates.filter((s) => s.expiresAt.getTime() > now.getTime());
      state.oidcStates.push({ ...row });
      state.oidcStates.sort(
        (a, b) =>
          a.expiresAt.getTime() - b.expiresAt.getTime() ||
          a.createdAt.getTime() - b.createdAt.getTime(),
      );
      if (state.oidcStates.length > maxStates) {
        state.oidcStates.splice(0, state.oidcStates.length - maxStates);
      }
    },
    async consumeState(_ex: Executor, stateHash: string, now: Date) {
      const idx = state.oidcStates.findIndex(
        (s) => s.stateHash === stateHash && s.expiresAt.getTime() > now.getTime(),
      );
      if (idx < 0) return undefined;
      const [removed] = state.oidcStates.splice(idx, 1);
      return removed;
    },
    async deleteState(_ex: Executor, stateHash: string) {
      state.oidcStates = state.oidcStates.filter((s) => s.stateHash !== stateHash);
    },
    async findLinkByIssuerSubject(_ex, issuer, subject) {
      const found = state.oidcLinks.find((l) => l.issuer === issuer && l.subject === subject);
      return found === undefined ? undefined : { ...found };
    },
    async findLinkByUserAndIssuer(_ex, userId, issuer) {
      const found = state.oidcLinks.find((l) => l.userId === userId && l.issuer === issuer);
      return found === undefined ? undefined : { ...found };
    },
    async findLinksByUserId(_ex, userId) {
      return state.oidcLinks
        .filter((l) => l.userId === userId)
        .sort(
          (a, b) =>
            a.createdAt.getTime() - b.createdAt.getTime() ||
            (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
        )
        .map((l) => ({ ...l }));
    },
    async insertLink(_ex, row: NewOidcLink) {
      const stored: OidcLinkRecord = {
        ...row,
        externalUsername: row.externalUsername ?? "",
        externalDisplayName: row.externalDisplayName ?? "",
      };
      state.oidcLinks.push(stored);
      return { ...stored };
    },
    async touchLink(_ex, id, patch) {
      const found = state.oidcLinks.find((l) => l.id === id);
      if (found) {
        found.externalUsername = patch.externalUsername;
        found.externalDisplayName = patch.externalDisplayName;
        found.lastLoginAt = patch.lastLoginAt;
        found.updatedAt = patch.lastLoginAt;
      }
    },
    async reassignLinks(_ex, sourceUserId, targetUserId, at) {
      for (const link of state.oidcLinks) {
        if (link.userId === sourceUserId) {
          link.userId = targetUserId;
          link.updatedAt = at;
        }
      }
    },
    async listAllLinks(_ex) {
      return state.oidcLinks
        .map((link) => {
          const user = state.users.find((u) => u.id === link.userId);
          return user === undefined ? undefined : { link: { ...link }, user: { ...user } };
        })
        .filter((item): item is NonNullable<typeof item> => item !== undefined)
        .sort(
          (a, b) =>
            b.link.lastLoginAt.getTime() - a.link.lastLoginAt.getTime() ||
            (a.link.id < b.link.id ? 1 : a.link.id > b.link.id ? -1 : 0),
        );
    },
    async mergeGroupMembers(_ex, sourceUserId, targetUserId) {
      const sourceGroups = state.members
        .filter((m) => m.userId === sourceUserId)
        .map((m) => m.groupId);
      const targetGroups = new Set(
        state.members.filter((m) => m.userId === targetUserId).map((m) => m.groupId),
      );
      let moved = 0;
      for (const groupId of sourceGroups) {
        if (!targetGroups.has(groupId)) {
          state.members.push({ groupId, userId: targetUserId });
          targetGroups.add(groupId);
          moved += 1;
        }
      }
      return moved;
    },
  };
}
