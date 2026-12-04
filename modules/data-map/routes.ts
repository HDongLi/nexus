import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import { dataMapSchema, readDataMapQuery, refreshOkSchema } from "./schemas.ts";

/**
 * 这个模块的路由声明（设计 13「契约」的两条路由，规格 DM-01，2026-12-04 T-0097）。只有形状，没有行为：
 * 生成契约文档时只读声明，不起数据库（铁律 5）。
 *
 * 两条的访问级别都是 user（规格 DM-01）：能看就能点（DM-36）。过滤由用例做（DM-05）；按 projectId 取一个看不见的工程
 * 和编号不存在回同一句话、同一个 404。查询串是严格对象：projectId 不是 UUID、或出现别的键，都是 400 invalid_request（DM-02）。
 * 这一片不新增错误码。归这一片的旧路径（/api/platform/data-map 等，DM-03）不保留：访问闸对没有声明的路由本来就回 404。
 */

const COLLECTION = `${API_PREFIX}/data-map`;

export const getDataMapRoute = route("user", {
  method: "get",
  path: COLLECTION,
  operationId: "getDataMap",
  summary: "数据地图",
  description:
    "每个看得见的工程一张：权威库那一句、每处落点的声明、声明的每条路径在不在/多大/多久前改的、完整性检查的发现、备份这一地。只读库：不连服务器、不跑 git。按短名升序；只含看得见工程、也看得见服务器的落点。generatedAt 是最近一轮测量开始的时刻，一轮都没跑过是空串。给了 projectId 只回那一个工程，看不见和不存在回得一样。",
  tags: ["data-map"],
  request: { query: readDataMapQuery },
  responses: {
    200: json(dataMapSchema, "数据地图"),
    ...errors(400, 401, 404, 500),
  },
});

export const refreshDataMapRoute = route("user", {
  method: "post",
  path: `${COLLECTION}/refresh`,
  operationId: "refreshDataMap",
  summary: "让下一轮测量立刻开始",
  description:
    "不等结果，立刻回 202；一轮正在跑时不再排第二轮，也回 202。结果照旧从读接口取。只踢测量轮，完整性检查按自己的节拍来。没有请求体。",
  tags: ["data-map"],
  responses: {
    202: json(refreshOkSchema, "排上了"),
    ...errors(401, 403, 500),
  },
});

/** 契约文档需要的全部内容：两条声明，访问级别各自带着。 */
export const dataMapContract = {
  name: "data-map",
  routes: [getDataMapRoute, refreshDataMapRoute],
} as const;
