/**
 * 读生成的接口文档的小件（2026-11-30，T-0052）：契约测试只读文档、不起数据库，这里把 JSON Schema 的包装拆开——
 * zod 4 的生成器把可空写成 anyOf 或 type 数组、把字面量写成只有一个取值的 enum，取值的写法跟着它走。
 * 发布模块的两个契约测试从这里拿；servers-contract.test.ts 自带一份同义的（那一片先落地，没回头去改它）。
 */

export interface Schema {
  [key: string]: unknown;
}

export interface Operation {
  operationId: string;
  description?: string;
  tags?: string[];
  "x-auth"?: string;
  security?: unknown;
  parameters?: Array<{ name: string; in: string; required?: boolean; schema?: Schema }>;
  requestBody?: { required?: boolean; content: Record<string, { schema: Schema }> };
  responses: Record<string, { content?: Record<string, { schema: Schema }> }>;
}

export const UUID = { type: "string", format: "uuid" };

/** 一个字面量成员的值：zod 4 的生成器把字面量写成只有一个取值的 enum（`{ enum: [""] }`），不是 const。 */
export function literal(schema: Schema): unknown {
  if (schema.const !== undefined) return schema.const;
  const choices = schema.enum as unknown[] | undefined;
  return choices !== undefined && choices.length === 1 ? choices[0] : undefined;
}

/** 可空：生成器有两种写法——type 里带 "null"，或者 anyOf 里有一个 type 是 null 的成员。 */
export function isNullable(schema: Schema): boolean {
  const types = schema.type as unknown;
  if (Array.isArray(types) && types.includes("null")) return true;
  return ((schema.anyOf as Schema[] | undefined) ?? []).some((member) => member.type === "null");
}

/** 去掉 JSON Schema 的包装：zod 的 union 写成 anyOf，里面只有一个「真」成员时就是它（另一个是 null 或空串）。 */
export function core(schema: Schema): Schema {
  const anyOf = schema.anyOf as Schema[] | undefined;
  if (anyOf === undefined) return schema;
  const real = anyOf.filter((member) => member.type !== "null" && literal(member) !== "");
  return real.length === 1 && real[0] !== undefined ? core(real[0]) : schema;
}

export const properties = (schema: Schema): Record<string, Schema> =>
  (schema.properties as Record<string, Schema>) ?? {};

/** 一个字段在契约里的名字列表：属性名、数组元素的、嵌套对象的。 */
export function fieldNames(schema: unknown, out: string[] = []): string[] {
  if (typeof schema !== "object" || schema === null) return out;
  const record = schema as {
    properties?: Record<string, unknown>;
    items?: unknown;
    anyOf?: unknown[];
  };
  for (const [name, inner] of Object.entries(record.properties ?? {})) {
    out.push(name);
    fieldNames(inner, out);
  }
  fieldNames(record.items, out);
  for (const member of record.anyOf ?? []) fieldNames(member, out);
  return out;
}

export const field = (schema: Schema, name: string): Schema => {
  const inner = properties(schema)[name];
  if (inner === undefined) throw new Error(`契约里没有字段 ${name}`);
  return inner;
};

export const body = (o: Operation): Schema =>
  core(o.requestBody?.content["application/json"]?.schema ?? {});

export const json = (o: Operation, status: string): Schema =>
  core(o.responses[status]?.content?.["application/json"]?.schema ?? {});

export const keysOf = (schema: Schema): string[] => Object.keys(properties(schema)).sort();

export const requiredOf = (schema: Schema): string[] =>
  (schema.required as string[] | undefined) ?? [];

/** 一条操作声明的全部参数（路径的、查询串的），按名字排：名字、在哪、是不是必填。 */
export const paramsOf = (o: Operation): Array<[string, string, boolean]> =>
  (o.parameters ?? [])
    .map((parameter): [string, string, boolean] => [
      parameter.name,
      parameter.in,
      parameter.required === true,
    ])
    .sort((a, b) => a[0].localeCompare(b[0]));

/** 一条操作的请求体和全部回应里出现过的字段名（扫秘密、扫连接档案用）。 */
export const namesOf = (o: Operation): string[] => [
  ...Object.values(o.requestBody?.content ?? {}).flatMap((media) => fieldNames(media.schema)),
  ...Object.values(o.responses).flatMap((response) =>
    Object.values(response.content ?? {}).flatMap((media) => fieldNames(media.schema)),
  ),
];
