import { describe, expect, it } from "vitest";
import { formatLocalTime } from "./time.ts";
import {
  reachabilityInfo,
  removeHint,
  REMOVE_HINT,
  REMOVE_HINT_BOUND,
  serverLetter,
  settingsKey,
  upsertServer,
  verifyInfo,
  type Server,
  type ServerSettings,
  type VerifyResult,
} from "./servers.ts";

const server = (patch: Partial<Server> = {}): Server => ({
  id: "11111111-1111-4111-8111-111111111111",
  name: "演示服务器",
  baseUrl: "",
  avatar: "",
  note: "",
  reachability: "unknown",
  reachabilityCheckedAt: "",
  lastReachableAt: "",
  createdAt: "2026-11-30T00:00:00.000Z",
  updatedAt: "2026-11-30T00:00:00.000Z",
  ...patch,
});

const WITH_PROFILE: ServerSettings = {
  connection: { user: "deploy", host: "10.0.0.1", port: 22 },
  appRoot: "",
};
const NO_PROFILE: ServerSettings = { connection: null, appRoot: "" };

describe("验活徽章的三种样子（规格 RL-65、设计 06a「页面」）", () => {
  it("通：绿点，「连得上」", () => {
    expect(reachabilityInfo(server({ reachability: "ok" }), undefined)).toEqual({
      tone: "ok",
      label: "连得上",
    });
  });

  it("连不上：红点，带「上次连得上」的时刻；从没连得上过就不带后半句", () => {
    expect(reachabilityInfo(server({ reachability: "unreachable" }), undefined)).toEqual({
      tone: "fail",
      label: "连不上",
    });
    const since = server({
      reachability: "unreachable",
      lastReachableAt: "2026-11-30T01:02:03.000Z",
    });
    expect(reachabilityInfo(since, undefined)).toEqual({
      tone: "fail",
      label: `连不上 · 上次连得上 ${formatLocalTime("2026-11-30T01:02:03.000Z")}`,
    });
  });

  it("没探过：灰点，「还没验证过」；管理员的卡里取了设置、这台确实没配档案，才说得出「没配置」", () => {
    const fresh = server();
    // 没取设置（非管理员的卡、还在取、取失败）：不下「没配置」的结论。
    expect(reachabilityInfo(fresh, undefined)).toEqual({ tone: "neutral", label: "还没验证过" });
    // 取到了、也配了档案：只是还没探过。
    expect(reachabilityInfo(fresh, WITH_PROFILE)).toEqual({ tone: "neutral", label: "还没验证过" });
    // 取到了、档案是空的：没配档案的不探，停在 unknown（规格 RL-21）。
    expect(reachabilityInfo(fresh, NO_PROFILE)).toEqual({ tone: "neutral", label: "没配置" });
  });

  it("取了设置只影响「没探过」那一种：通和连不上照旧", () => {
    expect(reachabilityInfo(server({ reachability: "ok" }), NO_PROFILE).label).toBe("连得上");
    expect(reachabilityInfo(server({ reachability: "unreachable" }), NO_PROFILE).label).toBe(
      "连不上",
    );
  });
});

describe("头像字", () => {
  it("设了就用设的；空着回落成名字的第一个字（按码点取，一个四字节字符算一个）", () => {
    expect(serverLetter(server({ avatar: "生" }))).toBe("生");
    expect(serverLetter(server({ name: "prod-a" }))).toBe("p");
    expect(serverLetter(server({ name: "演示服务器" }))).toBe("演");
    expect(serverLetter(server({ name: "🛰生产" }))).toBe("🛰");
    expect(serverLetter(server({ name: "" }))).toBe("?");
  });
});

describe("验证连接的结果条（规格 RL-20）", () => {
  it("通：一句成功提示，带用了多少毫秒", () => {
    const ok: VerifyResult = { ok: true, latencyMs: 37 };
    expect(verifyInfo(ok)).toEqual({
      tone: "success",
      title: "连接正常",
      detail: "连得上，用了 37 毫秒。",
    });
    // 0 毫秒也是数：本机的假执行器一瞬就回。
    expect(verifyInfo({ ok: true, latencyMs: 0 }).detail).toBe("连得上，用了 0 毫秒。");
  });

  it("不通：原因是服务器写的那句人话，页面照转述、不改写", () => {
    expect(verifyInfo({ ok: false, reason: "平台认不过钥匙，登录不上这台服务器" })).toEqual({
      tone: "error",
      title: "连接不通",
      detail: "平台认不过钥匙，登录不上这台服务器",
    });
  });
});

describe("清单缓存", () => {
  const a = server({ id: "a", name: "alpha" });
  const z = server({ id: "z", name: "Zed" });

  it("已有的原位换掉：改了名也不挪窝，次序交给紧跟着的重取", () => {
    const renamed = { ...z, name: "beta" };
    expect(upsertServer([a, z], renamed)).toEqual([a, renamed]);
  });

  it("新的一台按不分大小写的名字插进去：Zed 排在 alpha 后面（同服务器的 lower(name) 排法）", () => {
    expect(upsertServer([a], z)).toEqual([a, z]);
    expect(upsertServer([z], a)).toEqual([a, z]);
    // 一样长的名字按编号也分不出先后：插在相等的那些后面。
    const same = server({ id: "b", name: "ALPHA" });
    expect(upsertServer([a, z], same)).toEqual([a, same, z]);
    expect(upsertServer([], a)).toEqual([a]);
  });
});

describe("缓存的键", () => {
  it("连接设置按服务器编号各一份，和清单同在「servers」这一个前缀下（刷新时一并作废）", () => {
    expect(settingsKey("s-1")).toEqual(["servers", "settings", "s-1"]);
    expect(settingsKey("s-1")[0]).toBe("servers");
  });
});

describe("移除服务器第一下之后常显的那句（规格 RL-67，审查 D-07）", () => {
  it("页面知道这台上确实有绑定时说肯定的那句；不知道时说条件句——两句都说到要先移走工程", () => {
    expect(removeHint(true)).toBe(REMOVE_HINT_BOUND);
    expect(removeHint(undefined)).toBe(REMOVE_HINT);
    expect(removeHint(false)).toBe(REMOVE_HINT);
    for (const sentence of [REMOVE_HINT, REMOVE_HINT_BOUND]) {
      expect(sentence).toContain("先把工程移出这台");
      expect(sentence).toContain("移除会被拒绝");
    }
    // 两句不同：说肯定的那句不带「时」这个条件词。
    expect(REMOVE_HINT_BOUND).not.toContain("时移除");
  });
});
