/**
 * 规范客观实体 URI（`nx://<objectType>/<objectId>`）构造、解析与校验纯函数（2026-12-12 T-0133，设计 §2.1）。
 * 按 `"nx://"` 前缀后的首个 `"/"` 切分实体类型与实体标识，无歧义兼容含冒号或子斜杠的复合标识。
 */
import { z } from "zod";
import { isOntologyObjectType, type OntologyObjectType } from "./types.ts";

export const ONTOLOGY_URI_PREFIX = "nx://" as const;
export const ONTOLOGY_OBJECT_ID_MAX_LENGTH = 160 as const;

export type OntologyUri = `${typeof ONTOLOGY_URI_PREFIX}${OntologyObjectType}/${string}`;

export interface ParseOntologyUriSuccess {
  readonly ok: true;
  readonly uri: string;
  readonly objectType: OntologyObjectType;
  readonly objectId: string;
}

export interface ParseOntologyUriFailure {
  readonly ok: false;
  readonly reason: string;
}

export type ParseOntologyUriResult = ParseOntologyUriSuccess | ParseOntologyUriFailure;

// 2026-12-12 T-0133：阻断全部 C0/C1 控制字符与 Unicode 行/段分隔符，防止日志注入、JSONL 断行与终端转义污染。
const CONTROL_CHAR_PATTERN = /[\p{Cc}\u{2028}\u{2029}]/u;
const WHITESPACE_PATTERN = /\s/u;

function validateOntologyObjectId(objectId: unknown): string | null {
  if (typeof objectId !== "string") return "实体标识必须为字符串";
  if (objectId.length === 0) return "实体标识不能为空";
  if (CONTROL_CHAR_PATTERN.test(objectId)) return "实体标识不能包含控制字符或行段分隔符";
  if (objectId.trim().length === 0) return "实体标识不能为空白字符串";
  if (objectId.trim() !== objectId) return "实体标识不能包含首尾空白";
  if (WHITESPACE_PATTERN.test(objectId)) return "实体标识不能包含空白字符";
  if (objectId.length > ONTOLOGY_OBJECT_ID_MAX_LENGTH) {
    return `实体标识长度不能超过 ${String(ONTOLOGY_OBJECT_ID_MAX_LENGTH)} 个字符`;
  }
  return null;
}

type ValidatedParts =
  | { readonly ok: true; readonly objectType: OntologyObjectType; readonly objectId: string }
  | ParseOntologyUriFailure;

function validateOntologyUriParts(objectType: unknown, objectId: unknown): ValidatedParts {
  if (typeof objectType !== "string" || objectType.length === 0) {
    return { ok: false, reason: "实体类型不能为空" };
  }
  if (!isOntologyObjectType(objectType)) {
    return { ok: false, reason: `未知的客观实体类型: ${objectType}` };
  }
  const idError = validateOntologyObjectId(objectId);
  if (idError !== null) {
    return { ok: false, reason: idError };
  }
  return { ok: true, objectType, objectId: objectId as string };
}

/** 构造规范实体 URI `nx://<objectType>/<objectId>`；任何非法类型或标识均抛确定性 `RangeError`。 */
export function formatOntologyUri(objectType: OntologyObjectType, objectId: string): string {
  const checked = validateOntologyUriParts(objectType, objectId);
  if (!checked.ok) {
    throw new RangeError(`无法构造规范实体 URI：${checked.reason}`);
  }
  return `${ONTOLOGY_URI_PREFIX}${checked.objectType}/${checked.objectId}`;
}

/** 安全构造规范实体 URI；当实体类型或标识不合法时返回 `null` 而非抛出异常。 */
export function tryFormatOntologyUri(
  objectType: OntologyObjectType,
  objectId: string,
): string | null {
  const checked = validateOntologyUriParts(objectType, objectId);
  return checked.ok ? `${ONTOLOGY_URI_PREFIX}${checked.objectType}/${checked.objectId}` : null;
}

/** 解析并校验规范实体 URI：要求精确以 `"nx://"` 开头，并按前缀后首个 `"/"` 切分类型与标识。 */
export function parseOntologyUri(uri: string): ParseOntologyUriResult {
  if (typeof uri !== "string" || uri.length === 0) {
    return { ok: false, reason: "规范实体 URI 不能为空" };
  }
  if (!uri.startsWith(ONTOLOGY_URI_PREFIX)) {
    return { ok: false, reason: '规范实体 URI 必须精确以 "nx://" 开头' };
  }
  const rest = uri.slice(ONTOLOGY_URI_PREFIX.length);
  const firstSlashIndex = rest.indexOf("/");
  if (firstSlashIndex === -1) {
    return { ok: false, reason: '规范实体 URI 缺少 "<objectType>/<objectId>" 分隔斜杠' };
  }
  if (firstSlashIndex === 0) {
    return { ok: false, reason: "实体类型不能为空" };
  }
  const checked = validateOntologyUriParts(
    rest.slice(0, firstSlashIndex),
    rest.slice(firstSlashIndex + 1),
  );
  if (!checked.ok) {
    return checked;
  }
  return { ok: true, uri, objectType: checked.objectType, objectId: checked.objectId };
}

/** 判断给定字符串是否为合法的规范实体 URI。 */
export function isOntologyUri(value: string): boolean {
  return parseOntologyUri(value).ok;
}

export const ontologyUriSchema = z.string().superRefine((value, ctx) => {
  const parsed = parseOntologyUri(value);
  if (!parsed.ok) {
    ctx.addIssue({ code: "custom", message: parsed.reason });
  }
});
