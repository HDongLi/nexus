/**
 * 云厂商无关的对象存储抽象接口与对象键纯函数（规格 DR-08、DR-12；设计 P6 §2.5）。
 * service.ts、runner.ts、repo.ts 与路由层只认识本文件定义的接口，不出现具体云厂商协议细节。
 */

export interface ObjectStoreTarget {
  readonly provider: string;
  readonly bucket: string;
  readonly region: string;
  readonly prefix: string;
  readonly fingerprint: string;
}

export interface RemoteHeadResult {
  exists: boolean;
  sizeBytes: number;
  sha256: string;
}

export interface UploadFileInput {
  objectKey: string;
  localPath: string;
  sizeBytes: number;
  sha256: string;
  md5Base64?: string | undefined;
  contentType: string;
  onProgress?: ((uploadedBytes: number) => void) | undefined;
  signal?: AbortSignal | undefined;
}

export interface ObjectStoreAdapter {
  readonly target: ObjectStoreTarget;
  headObject(objectKey: string, signal?: AbortSignal): Promise<RemoteHeadResult>;
  uploadFile(input: UploadFileInput): Promise<{ etag: string }>;
  putJson(objectKey: string, body: string, signal?: AbortSignal): Promise<void>;
  deleteObject(objectKey: string, signal?: AbortSignal): Promise<void>;
}

export type ObjectStoreErrorKind =
  | "auth_failed"
  | "bucket_not_found"
  | "network_error"
  | "timed_out"
  | "aborted"
  | "remote_error";

export class ObjectStoreError extends Error {
  readonly kind: ObjectStoreErrorKind;
  readonly status: number | undefined;
  readonly code: string | undefined;

  constructor(
    kind: ObjectStoreErrorKind,
    message: string,
    details?: { status?: number | undefined; code?: string | undefined; cause?: unknown },
  ) {
    super(message, details?.cause === undefined ? undefined : { cause: details.cause });
    this.name = "ObjectStoreError";
    this.kind = kind;
    this.status = details?.status;
    this.code = details?.code;
  }
}

const SAFE_OBJECT_KEY = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

/** 非密钥目标指纹，用于隔离不同桶或前缀的新鲜度、去重与保留轮换记录（规格「术语」）。 */
export function targetFingerprintOf(parts: {
  provider: string;
  bucket: string;
  region: string;
  prefix: string;
}): string {
  return `${parts.provider}:${parts.bucket}:${parts.region}:${parts.prefix}`;
}

export function isSafeObjectKey(key: string): boolean {
  if (!SAFE_OBJECT_KEY.test(key)) return false;
  if (key.endsWith("/") || key.includes("//")) return false;
  return !key.split("/").some((segment) => segment === "" || segment === "." || segment === "..");
}

export function artifactObjectKey(
  prefix: string,
  projectId: string,
  bindingId: string,
  fileName: string,
): string {
  const key = `${prefix}/artifacts/${projectId}/${bindingId}/${fileName}`;
  if (!isSafeObjectKey(key)) throw new Error("不安全的对象存储路径键");
  return key;
}

function formatUtcStamp(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, "0");
  return [
    String(date.getUTCFullYear()),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
    "T",
    pad(date.getUTCHours()),
    pad(date.getUTCMinutes()),
    pad(date.getUTCSeconds()),
    "Z",
  ].join("");
}

export function runManifestObjectKey(prefix: string, startedAt: Date, runId: string): string {
  const key = `${prefix}/runs/${formatUtcStamp(startedAt)}-${runId.slice(0, 8)}/manifest.json`;
  if (!isSafeObjectKey(key)) throw new Error("不安全的清单对象键");
  return key;
}

export function latestPointerObjectKey(prefix: string): string {
  const key = `${prefix}/latest.json`;
  if (!isSafeObjectKey(key)) throw new Error("不安全的指针对象键");
  return key;
}
