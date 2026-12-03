import { DrizzleQueryError } from "drizzle-orm";
import { pino, type LoggerOptions } from "pino";

/**
 * 平台日志器对 `err` 这个键的序列化（2026-12-03 T-0093 审查 D-04）：pino 缺省的那一套，外加一条——写库的查询错不带参数。
 *
 * drizzle 的 DrizzleQueryError 把整句 SQL 和全部参数拼在 message 上，query、params 又是它自己的属性，堆栈的第一行
 * 还重复一遍 message；照缺省的序列化，用户的话（比如内部备注的正文）就进了平台日志。查询错只留四样：类型、
 * 哪张表（从 SQL 文本里取名字，SQL 里只有占位符）、数据库的错误码和约束名（沿 cause 链找）、调用帧。
 * 两头的 message 都不记：drizzle 的带着参数，数据库的在个别错误里会引用参数值。
 *
 * 装在日志器上（main.ts 和测试的 memoryLog），不散在各个记日志的地方：全平台的 `log.error({ err }, …)` 一处管到，
 * 没有漏掉的。别的错照 pino 的缺省走（带堆栈和 message），已有断言它们的用例不受影响。
 *
 * 只管最外层的 err：查询错若被包在另一个错的 cause 里，参数仍会进日志（缺省的序列化会把 cause 的 message 拼进去）；
 * 仓里现在没有这种代码（2026-12-03 复核，编排者定，记在这里）。
 */

/** SQL 文本里先出现的那张表：insert into "x"、update "x"、from "x"、delete from "x"（drizzle 生成的写法，名字带双引号）。 */
const TABLE_IN_SQL = /(?:insert\s+into|update|from|delete\s+from)\s+"([^"]+)"/i;

/** 查询错进日志的样子。 */
function queryErrorForLog(err: DrizzleQueryError): Record<string, unknown> {
  let current: unknown = err;
  let code: string | undefined;
  let constraint: string | undefined;
  for (let depth = 0; depth < 8 && typeof current === "object" && current !== null; depth++) {
    const detail = current as { code?: unknown; constraint?: unknown };
    if (code === undefined && typeof detail.code === "string") code = detail.code;
    if (constraint === undefined && typeof detail.constraint === "string") {
      constraint = detail.constraint;
    }
    current = (current as { cause?: unknown }).cause;
  }
  const table = TABLE_IN_SQL.exec(err.query)?.[1];
  // 堆栈的第一行是「Error: <message>」——message 带着参数，只留下面的调用帧。
  const framesAt = err.stack?.indexOf("\n    at ") ?? -1;
  const stack = framesAt === -1 ? undefined : err.stack?.slice(framesAt + 1);
  return {
    type: "QueryError",
    ...(table === undefined ? {} : { table }),
    ...(code === undefined ? {} : { code }),
    ...(constraint === undefined ? {} : { constraint }),
    ...(stack === undefined ? {} : { stack }),
  };
}

export const logSerializers: NonNullable<LoggerOptions["serializers"]> = {
  err: (err: unknown) =>
    err instanceof DrizzleQueryError
      ? queryErrorForLog(err)
      : pino.stdSerializers.err(err as Error),
};
