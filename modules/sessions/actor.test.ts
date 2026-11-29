import { describe, expect, it } from "vitest";
import {
  actorCanSee,
  actorIdField,
  isPlatform,
  operatorOf,
  platformCaller,
  stopRequestOf,
  type Actor,
} from "./actor.ts";
import type { Caller, SessionsContext } from "./shared.ts";

/**
 * 没有账号的调用方（2026-11-29 第 5 片加盖；规格 Q-51、裁决 5；设计 05「会话模块要加的几样」第 1、3 条）。
 * 钉三件事：认得出人和平台；JSON 变不出平台调用方（编排者加的安全约束）；事件与拉起链上的操作者怎么记。
 * 路由层面「任何请求头都造不出无账号调用」在 apps/api 的集成测试里打（未登录一律 401）。
 */

const ALICE = "00000000-0000-4000-8000-0000000000a1";
const BOB = "00000000-0000-4000-8000-0000000000b2";
const SESSION = "00000000-0000-4000-8000-0000000005e5";
const PROJECT = "00000000-0000-4000-8000-0000000000a4";

const alice: Caller = { id: ALICE, isAdmin: false, groupIds: [] };

describe("isPlatform / platformCaller", () => {
  it("人不是平台、平台是平台；管理员也是人", () => {
    const cases: Array<[string, Actor, boolean]> = [
      ["普通账号", alice, false],
      ["管理员", { id: ALICE, isAdmin: true, groupIds: [] }, false],
      ["平台、不替谁", platformCaller(), true],
      ["平台、替某人", platformCaller(BOB), true],
    ];
    for (const [label, actor, expected] of cases) {
      expect(isPlatform(actor), label).toBe(expected);
    }
  });

  it("behalfOf：给了才有这个键", () => {
    const bare = platformCaller();
    expect("behalfOf" in bare).toBe(false);
    expect(Object.keys(platformCaller(BOB))).toEqual(["behalfOf"]);
    expect(platformCaller(BOB).behalfOf).toBe(BOB);
  });

  it("JSON 变不出平台调用方：序列化丢符号键，照着样子拼的也不是那一把钥匙", () => {
    // 请求体是 JSON：解析出来的对象没有符号键。
    const parsed = JSON.parse(JSON.stringify(platformCaller(BOB))) as Actor;
    expect(isPlatform(parsed)).toBe(false);
    // 登记在全局的 Symbol.for、同一个描述的新 Symbol，都不是 PLATFORM（它用 Symbol()，不登记）。
    const forged = [
      { [Symbol.for("nexus.sessions.platform")]: true } as unknown as Actor,
      { [Symbol("nexus.sessions.platform")]: true, behalfOf: BOB } as unknown as Actor,
      { behalfOf: BOB } as unknown as Actor,
      { platform: true, behalfOf: BOB } as unknown as Actor,
      { ...alice, behalfOf: BOB },
    ];
    for (const [index, actor] of forged.entries()) {
      expect(isPlatform(actor), `第 ${String(index + 1)} 个伪造的`).toBe(false);
    }
  });
});

describe("操作者怎么记（设计 05「记法」第 3、4 条）", () => {
  it("operatorOf：人是本人，平台是它替的人，平台自己没有", () => {
    const cases: Array<[string, Actor, string | undefined]> = [
      ["人", alice, ALICE],
      ["平台替人", platformCaller(BOB), BOB],
      ["平台自己", platformCaller(), undefined],
    ];
    for (const [label, actor, expected] of cases) {
      expect(operatorOf(actor), label).toBe(expected);
    }
  });

  it("actorIdField：有操作者带这一对，没有就缺键——不是空串，也不是 null", () => {
    expect(actorIdField(ALICE)).toEqual({ actorId: ALICE });
    expect(actorIdField(BOB)).toEqual({ actorId: BOB });
    for (const empty of [undefined, null]) {
      const field = actorIdField(empty);
      expect("actorId" in field).toBe(false);
      expect(JSON.stringify(field)).toBe("{}");
    }
  });

  it("stopRequestOf：人停按人记；平台替人停也按人记、操作者是那个人；平台自己收按平台记、不带操作者", () => {
    expect(stopRequestOf(SESSION, alice, "req-1")).toEqual({
      sessionId: SESSION,
      reason: "person",
      actorId: ALICE,
      traceId: "req-1",
    });
    expect(stopRequestOf(SESSION, platformCaller(BOB), undefined)).toEqual({
      sessionId: SESSION,
      reason: "person",
      actorId: BOB,
      traceId: undefined,
    });
    const own = stopRequestOf(SESSION, platformCaller(), undefined);
    expect(own).toEqual({ sessionId: SESSION, reason: "platform", traceId: undefined });
    expect("actorId" in own).toBe(false);
  });
});

describe("actorCanSee：平台不判可见性，人照旧问工程模块", () => {
  function contextWith(answer: boolean): {
    ctx: SessionsContext;
    asked: string[];
  } {
    const asked: string[] = [];
    const ctx = {
      deps: {
        canSeeProject: async (caller: Caller, projectId: string): Promise<boolean> => {
          asked.push(`${caller.id}:${projectId}`);
          return answer;
        },
      },
    } as unknown as SessionsContext;
    return { ctx, asked };
  }

  it("表驱动：平台一次都不问；人问一次、答案照抄", async () => {
    for (const answer of [true, false]) {
      const { ctx, asked } = contextWith(answer);
      expect(await actorCanSee(ctx, platformCaller(BOB), PROJECT), "平台替人").toBe(true);
      expect(await actorCanSee(ctx, platformCaller(), PROJECT), "平台自己").toBe(true);
      expect(asked, "平台不该问可见性").toEqual([]);
      expect(await actorCanSee(ctx, alice, PROJECT), "人").toBe(answer);
      expect(asked).toEqual([`${ALICE}:${PROJECT}`]);
    }
  });
});
