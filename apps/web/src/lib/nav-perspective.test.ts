import { describe, expect, it } from "vitest";
import {
  NAV_PERSPECTIVE_STORAGE_KEY,
  classifyRoutePerspective,
  parseNavPerspective,
  readStoredPerspective,
  resolveEffectivePerspective,
  writeStoredPerspective,
} from "./nav-perspective.ts";

describe("三态双视角侧栏纯规则（AP-12 / 设计 §3.2）", () => {
  it("parseNavPerspective 仅接受 portal 与 dev", () => {
    expect(parseNavPerspective("portal")).toBe("portal");
    expect(parseNavPerspective("dev")).toBe("dev");
    expect(parseNavPerspective("all")).toBeNull();
    expect(parseNavPerspective("")).toBeNull();
    expect(parseNavPerspective(null)).toBeNull();
    expect(parseNavPerspective(undefined)).toBeNull();
  });

  it("按路由精确划分门户专属、研发专属与双面共有/中性路径", () => {
    for (const portalPath of ["/apps", "/my-feedback", "/prod"]) {
      expect(classifyRoutePerspective(portalPath), portalPath).toBe("portal");
    }
    for (const devPath of [
      "/",
      "/dev",
      "/stalker",
      "/literature",
      "/cybernetics",
      "/agent-topology",
      "/projects",
      "/projects/11111111-1111-4111-8111-111111111111",
      "/sessions",
      "/sessions/11111111-1111-4111-8111-111111111111",
      "/mcp-gateway",
      "/servers",
      "/receipts",
    ]) {
      expect(classifyRoutePerspective(devPath), devPath).toBe("dev");
    }
    for (const neutralPath of [
      "/feedback",
      "/people",
      "/groups",
      "/data-map",
      "/ai-gateway",
      "/settings",
      "/access-tokens",
      "/no-such-page",
    ]) {
      expect(classifyRoutePerspective(neutralPath), neutralPath).toBe("neutral");
    }
  });

  it("prod 与 dev 面固定单一视角且不触发存储副作用", () => {
    expect(resolveEffectivePerspective("prod", "/dev", "dev")).toEqual({
      perspective: "portal",
      shouldPersist: false,
    });
    expect(resolveEffectivePerspective("prod", "/people", "dev")).toEqual({
      perspective: "portal",
      shouldPersist: false,
    });
    expect(resolveEffectivePerspective("dev", "/apps", "portal")).toEqual({
      perspective: "dev",
      shouldPersist: false,
    });
    expect(resolveEffectivePerspective("dev", "/people", "portal")).toEqual({
      perspective: "dev",
      shouldPersist: false,
    });
  });

  it("all 面在门户/研发专属路由自动同步视角，在共有/未知路由保持当前记忆不覆写", () => {
    expect(resolveEffectivePerspective("all", "/apps", "dev")).toEqual({
      perspective: "portal",
      shouldPersist: true,
    });
    expect(resolveEffectivePerspective("all", "/prod", "dev")).toEqual({
      perspective: "portal",
      shouldPersist: true,
    });
    expect(resolveEffectivePerspective("all", "/", "portal")).toEqual({
      perspective: "dev",
      shouldPersist: true,
    });
    expect(resolveEffectivePerspective("all", "/dev", "portal")).toEqual({
      perspective: "dev",
      shouldPersist: true,
    });
    expect(resolveEffectivePerspective("all", "/people", "portal")).toEqual({
      perspective: "portal",
      shouldPersist: false,
    });
    expect(resolveEffectivePerspective("all", "/feedback", "dev")).toEqual({
      perspective: "dev",
      shouldPersist: false,
    });
    expect(resolveEffectivePerspective("all", "/no-such-page", "dev")).toEqual({
      perspective: "dev",
      shouldPersist: false,
    });
  });

  it("localStorage 读写：正常持久化，异常值或抛错时安全回退 dev", () => {
    const store = new Map<string, string>();
    const fakeStorage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
    };
    expect(readStoredPerspective(fakeStorage)).toBe("dev");
    writeStoredPerspective("portal", fakeStorage);
    expect(store.get(NAV_PERSPECTIVE_STORAGE_KEY)).toBe("portal");
    expect(readStoredPerspective(fakeStorage)).toBe("portal");

    store.set(NAV_PERSPECTIVE_STORAGE_KEY, "corrupted");
    expect(readStoredPerspective(fakeStorage)).toBe("dev");

    const throwingStorage = {
      getItem: (): string | null => {
        throw new Error("SecurityError");
      },
      setItem: (): void => {
        throw new Error("QuotaExceededError");
      },
    };
    expect(readStoredPerspective(throwingStorage)).toBe("dev");
    expect(() => writeStoredPerspective("portal", throwingStorage)).not.toThrow();
  });
});
