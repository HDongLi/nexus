/**
 * 客观语义本体模块错误码与业务异常（2026-12-12 T-0134，铁律 6、设计 §2.2.3）。
 * 严守休谟法则：仅表达只读图查询的资源未命中或参数校验异常，不含任何策略拦截或审批错误码。
 */

export const ontologyErrorCodes = {
  objectNotFound: "ontology_object_not_found",
} as const;

export type OntologyErrorCode = (typeof ontologyErrorCodes)[keyof typeof ontologyErrorCodes];
export type OntologyErrorStatus = 400 | 404;

export class OntologyError extends Error {
  readonly status: OntologyErrorStatus;
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    status: OntologyErrorStatus,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "OntologyError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}
