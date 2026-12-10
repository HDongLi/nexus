import {
  BRIDGE_NODE_ID_PATTERN,
  validateBridgePeerUrl,
  type FaceBridgePeerConfig,
  type FaceBridgeRuntimeConfig,
} from "@nexus/face-bridge";
import { z } from "zod";

/**
 * 跨面协同桥启动期环境变量校验（2026-12-10 T-0117，设计 2B §3.1、§3.3）：
 * - Prod 侧（BRIDGE_NODE_ID / BRIDGE_DEV_BASE_URL / BRIDGE_SHARED_SECRET）全有或全无校验；
 * - Dev 侧 BRIDGE_PEERS_JSON 按 secretEnvName 间接解引用各 Prod 节点独立环境变量（一机一密，严禁 JSON 内嵌明文密钥）；
 * - 数据库与日志零明文密钥回显。
 */

const SECRET_MIN_LENGTH = 32;
const VISIBLE_ASCII_SECRET_RE = /^[\x21-\x7e]{32,512}$/;
const SECRET_ENV_NAME_RE = /^[A-Z][A-Z0-9_]{1,127}$/;
const RESERVED_NODE_IDS = new Set(["dev", "local"]);

const optionalTrimmed = z
  .string()
  .trim()
  .optional()
  .transform((value) => (value === "" ? undefined : value));

const optionalSecret = z
  .string()
  .optional()
  .transform((value) => (value === undefined || value.trim() === "" ? undefined : value));

const boundedIntEnv = (min: number, max: number, fallback: number) =>
  z.preprocess(
    (value) =>
      value === undefined
        ? fallback
        : typeof value === "string" && value.trim() === ""
          ? Number.NaN
          : value,
    z.coerce.number().int().min(min).max(max),
  );

export const faceBridgeEnvFields = {
  BRIDGE_NODE_ID: optionalTrimmed,
  BRIDGE_DEV_BASE_URL: optionalTrimmed,
  BRIDGE_DEV_PUBLIC_ORIGIN: optionalTrimmed,
  BRIDGE_SHARED_SECRET: optionalSecret,
  BRIDGE_PEERS_JSON: optionalTrimmed,
  BRIDGE_TICKET_TTL_SECONDS: boundedIntEnv(10, 120, 60),
};

const envObject = z.object(faceBridgeEnvFields);
export type FaceBridgeEnvValues = z.output<typeof envObject>;

const peerJsonEntrySchema = z.strictObject({
  nodeId: z.string(),
  secretEnvName: z.string(),
  baseUrl: z.string().optional(),
});

function failEnv(name: string, message: string): never {
  throw new Error(`环境变量不合法：\n${name}: ${message}`);
}

function validateNodeId(envName: string, nodeId: string): string {
  if (!BRIDGE_NODE_ID_PATTERN.test(nodeId) || RESERVED_NODE_IDS.has(nodeId)) {
    failEnv(
      envName,
      "节点标识格式不合法（需匹配 /^[a-z0-9][a-z0-9-]{1,31}$/ 且不得使用保留字 dev/local）",
    );
  }
  return nodeId;
}

function validateSharedSecret(envName: string, secret: string | undefined): string {
  if (secret === undefined) {
    failEnv(envName, "未设置共享签名密钥");
  }
  if (secret.length < SECRET_MIN_LENGTH || !VISIBLE_ASCII_SECRET_RE.test(secret)) {
    failEnv(envName, `共享签名密钥长度至少 ${String(SECRET_MIN_LENGTH)} 位 ASCII 可见字符`);
  }
  return secret;
}

export function resolveFaceBridgeConfig(
  data: FaceBridgeEnvValues,
  rawEnv: NodeJS.ProcessEnv,
  nodeEnv: "development" | "test" | "production",
): FaceBridgeRuntimeConfig {
  const requireHttpsUnlessInternal = nodeEnv === "production";

  const prodCore: Array<[string, string | undefined]> = [
    ["BRIDGE_NODE_ID", data.BRIDGE_NODE_ID],
    ["BRIDGE_DEV_BASE_URL", data.BRIDGE_DEV_BASE_URL],
    ["BRIDGE_SHARED_SECRET", data.BRIDGE_SHARED_SECRET],
  ];
  const prodCorePresent = prodCore.filter(([, value]) => value !== undefined).length;
  const anyProdSet = prodCorePresent > 0 || data.BRIDGE_DEV_PUBLIC_ORIGIN !== undefined;
  const anyDevSet = data.BRIDGE_PEERS_JSON !== undefined;

  if (anyProdSet && anyDevSet) {
    failEnv(
      "BRIDGE_PEERS_JSON",
      "同一实例不能同时配置生产侧（BRIDGE_NODE_ID）与开发侧（BRIDGE_PEERS_JSON）跨面桥",
    );
  }

  if (anyProdSet) {
    if (prodCorePresent < prodCore.length) {
      const missing = prodCore.filter(([, value]) => value === undefined).map(([name]) => name);
      failEnv(
        missing.join(", "),
        "生产侧跨面桥配置不完整，必须同时提供 BRIDGE_NODE_ID、BRIDGE_DEV_BASE_URL 与 BRIDGE_SHARED_SECRET",
      );
    }
    const nodeId = validateNodeId("BRIDGE_NODE_ID", data.BRIDGE_NODE_ID!);
    const sharedSecret = validateSharedSecret("BRIDGE_SHARED_SECRET", data.BRIDGE_SHARED_SECRET);
    let devBaseUrl: string;
    try {
      devBaseUrl = validateBridgePeerUrl(data.BRIDGE_DEV_BASE_URL!, {
        requireHttpsUnlessInternal,
      });
    } catch (err) {
      failEnv("BRIDGE_DEV_BASE_URL", (err as Error).message);
    }
    let devPublicOrigin: string;
    if (data.BRIDGE_DEV_PUBLIC_ORIGIN === undefined) {
      devPublicOrigin = new URL(devBaseUrl).origin;
    } else {
      try {
        devPublicOrigin = validateBridgePeerUrl(data.BRIDGE_DEV_PUBLIC_ORIGIN, {
          requireHttpsUnlessInternal,
          originOnly: true,
        });
      } catch (err) {
        failEnv("BRIDGE_DEV_PUBLIC_ORIGIN", (err as Error).message);
      }
    }
    return {
      mode: "prod",
      nodeId,
      devBaseUrl,
      devPublicOrigin,
      sharedSecret,
    };
  }

  if (anyDevSet) {
    let rawArray: unknown;
    try {
      rawArray = JSON.parse(data.BRIDGE_PEERS_JSON!) as unknown;
    } catch {
      failEnv("BRIDGE_PEERS_JSON", "不是合法的 JSON 数组");
    }
    if (!Array.isArray(rawArray) || rawArray.length === 0) {
      failEnv("BRIDGE_PEERS_JSON", "必须是非空对端配置数组");
    }
    const seenNodeIds = new Set<string>();
    const peers: FaceBridgePeerConfig[] = [];
    for (let i = 0; i < rawArray.length; i++) {
      const parsedEntry = peerJsonEntrySchema.safeParse(rawArray[i]);
      if (!parsedEntry.success) {
        failEnv(
          `BRIDGE_PEERS_JSON[${String(i)}]`,
          "每项仅允许 { nodeId, secretEnvName, baseUrl? }（严禁在 JSON 中直接书写明文密钥）",
        );
      }
      const entry = parsedEntry.data;
      const nodeId = validateNodeId(`BRIDGE_PEERS_JSON[${String(i)}].nodeId`, entry.nodeId);
      if (seenNodeIds.has(nodeId)) {
        failEnv(`BRIDGE_PEERS_JSON[${String(i)}].nodeId`, `重复的对端节点标识 ${nodeId}`);
      }
      seenNodeIds.add(nodeId);

      if (!SECRET_ENV_NAME_RE.test(entry.secretEnvName)) {
        failEnv(
          `BRIDGE_PEERS_JSON[${String(i)}].secretEnvName`,
          "secretEnvName 必须为合法大写环境变量名",
        );
      }
      const rawSecret = rawEnv[entry.secretEnvName];
      const trimmedCheck = rawSecret?.trim() === "" ? undefined : rawSecret;
      const sharedSecret = validateSharedSecret(entry.secretEnvName, trimmedCheck);

      let baseUrl: string | undefined;
      if (entry.baseUrl !== undefined && entry.baseUrl.trim() !== "") {
        try {
          baseUrl = validateBridgePeerUrl(entry.baseUrl.trim(), { requireHttpsUnlessInternal });
        } catch (err) {
          failEnv(`BRIDGE_PEERS_JSON[${String(i)}].baseUrl`, (err as Error).message);
        }
      }
      peers.push({
        nodeId,
        sharedSecret,
        ...(baseUrl === undefined ? {} : { baseUrl }),
      });
    }

    return {
      mode: "dev",
      ticketTtlSeconds: data.BRIDGE_TICKET_TTL_SECONDS,
      peers,
    };
  }

  return { mode: "disabled" };
}
