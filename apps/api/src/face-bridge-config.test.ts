import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.ts";

const VALID_SECRET_A = "alpha-shared-secret-0123456789abcdef";
const VALID_SECRET_B = "beta-shared-secret-0123456789abcdef!";

describe("跨面协同桥环境变量解析（config-face-bridge.ts）", () => {
  it("未配置任何 BRIDGE_* 时静默停用（mode=disabled）", () => {
    const cfg = loadConfig({});
    expect(cfg.faceBridge).toEqual({ mode: "disabled" });
  });

  it("Prod 侧支持全有或全无校验，缺项或短密钥快速失败且绝不回显密钥原文", () => {
    expect(() =>
      loadConfig({
        BRIDGE_NODE_ID: "prod-east",
        BRIDGE_DEV_BASE_URL: "https://dev.example.com",
      }),
    ).toThrow(/BRIDGE_SHARED_SECRET/);

    const shortSecret = "too-short-secret-value";
    try {
      loadConfig({
        BRIDGE_NODE_ID: "prod-east",
        BRIDGE_DEV_BASE_URL: "https://dev.example.com",
        BRIDGE_SHARED_SECRET: shortSecret,
      });
      expect.unreachable("短密钥必须拒绝启动");
    } catch (err) {
      expect((err as Error).message).toContain("BRIDGE_SHARED_SECRET");
      expect((err as Error).message).not.toContain(shortSecret);
    }

    const ok = loadConfig({
      BRIDGE_NODE_ID: "prod-east",
      BRIDGE_DEV_BASE_URL: "https://dev-internal.example.com/",
      BRIDGE_DEV_PUBLIC_ORIGIN: "https://dev.example.com",
      BRIDGE_SHARED_SECRET: VALID_SECRET_A,
    });
    expect(ok.faceBridge).toEqual({
      mode: "prod",
      nodeId: "prod-east",
      devBaseUrl: "https://dev-internal.example.com",
      devPublicOrigin: "https://dev.example.com",
      sharedSecret: VALID_SECRET_A,
    });
  });

  it("Dev 侧 BRIDGE_PEERS_JSON 按 secretEnvName 间接取密（一机一密），拒绝内联明文密钥与缺失环境变量", () => {
    expect(() =>
      loadConfig({
        BRIDGE_PEERS_JSON: JSON.stringify([
          {
            nodeId: "prod-east",
            secretEnvName: "BRIDGE_SECRET_PROD_EAST",
            sharedSecret: VALID_SECRET_A,
          },
        ]),
        BRIDGE_SECRET_PROD_EAST: VALID_SECRET_A,
      }),
    ).toThrow(/严禁在 JSON 中直接书写明文密钥/);

    expect(() =>
      loadConfig({
        BRIDGE_PEERS_JSON: JSON.stringify([
          { nodeId: "prod-east", secretEnvName: "BRIDGE_SECRET_PROD_EAST" },
        ]),
      }),
    ).toThrow(/BRIDGE_SECRET_PROD_EAST/);

    const ok = loadConfig({
      BRIDGE_PEERS_JSON: JSON.stringify([
        {
          nodeId: "prod-alpha",
          secretEnvName: "BRIDGE_SECRET_ALPHA",
          baseUrl: "https://prod-alpha.example.com/",
        },
        {
          nodeId: "prod-beta",
          secretEnvName: "BRIDGE_SECRET_BETA",
        },
      ]),
      BRIDGE_SECRET_ALPHA: VALID_SECRET_A,
      BRIDGE_SECRET_BETA: VALID_SECRET_B,
      BRIDGE_TICKET_TTL_SECONDS: "45",
    });
    expect(ok.faceBridge).toEqual({
      mode: "dev",
      ticketTtlSeconds: 45,
      peers: [
        {
          nodeId: "prod-alpha",
          sharedSecret: VALID_SECRET_A,
          baseUrl: "https://prod-alpha.example.com",
        },
        {
          nodeId: "prod-beta",
          sharedSecret: VALID_SECRET_B,
        },
      ],
    });
  });
});
