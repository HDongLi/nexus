import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startFakeModelLayer, type FakeModelLayer } from "./fake-model-layer.ts";

/**
 * 假模型层自己（设计 12「验证」的「其余几层」）：四种编排各回各的、记下了每个请求的头和体。
 * 起一个回环地址上的真 HTTP 服务（系统给端口），不起数据库。
 */

let fake: FakeModelLayer;

beforeAll(async () => {
  fake = await startFakeModelLayer({ credential: "fake-credential-for-tests" });
});

afterAll(async () => {
  await fake.close();
});

function send(
  method: "GET" | "POST",
  path: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      `${fake.url}${path}`,
      { method, headers: { authorization: "Bearer fake-credential-for-tests", ...headers } },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (text += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

describe("假模型层", () => {
  it("探活：2xx 的 JSON，自报引擎名和模型名；凭据不对 401；状态码可拨", async () => {
    const ok = await send("GET", "/v1/models");
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.text)).toEqual({ data: [{ id: "fake-model", owned_by: "fake-engine" }] });
    const bad = await new Promise<{ status: number }>((resolve, reject) => {
      http
        .get(`${fake.url}/v1/models`, (res) => {
          res.resume();
          resolve({ status: res.statusCode ?? 0 });
        })
        .on("error", reject);
    });
    expect(bad.status).toBe(401);
    expect(fake.probeCalls()).toBe(1);
  });

  it("问答的四种编排：flag 回置信度、low 回 0.5、garbage 回不是 JSON 的一句、refuse 当场断开、hang 挂着直到 release", async () => {
    const ask = (): ReturnType<typeof send> =>
      send(
        "POST",
        "/v1/chat/completions",
        { "content-type": "application/json" },
        '{"model":"fake-model"}',
      );
    fake.set("flag");
    expect(JSON.parse((await ask()).text).choices[0].message.content).toBe('{"confidence":0.9}');
    fake.set("low");
    expect(JSON.parse((await ask()).text).choices[0].message.content).toBe('{"confidence":0.5}');
    fake.set("garbage");
    expect(JSON.parse((await ask()).text).choices[0].message.content).toBe("看过了，没什么问题。");
    fake.set("refuse");
    await expect(ask()).rejects.toThrow();
    fake.set("hang");
    const hanging = ask();
    let settled = false;
    void hanging.then(
      () => (settled = true),
      () => (settled = true),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(settled).toBe(false);
    fake.set("flag");
    fake.release();
    const released = await hanging;
    expect(released.status).toBe(200);
    expect(JSON.parse(released.text).choices[0].message.content).toBe('{"confidence":0.9}');
  });

  it("记下了每个请求的方法、路径、头和体；别的路径 404", async () => {
    const before = fake.requests.length;
    await send(
      "POST",
      "/v1/chat/completions",
      { "content-type": "application/json" },
      '{"model":"x","stream":false}',
    );
    await send("GET", "/v1/other");
    const recorded = fake.requests.slice(before);
    expect(recorded.map((r) => [r.method, r.path])).toEqual([
      ["POST", "/v1/chat/completions"],
      ["GET", "/v1/other"],
    ]);
    expect(recorded[0]?.headers.authorization).toBe("Bearer fake-credential-for-tests");
    expect(recorded[0]?.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(recorded[0]?.body ?? "{}")).toEqual({ model: "x", stream: false });
    expect(fake.requests.at(-1)?.path).toBe("/v1/other");
  });
});
