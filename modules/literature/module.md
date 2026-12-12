# 模块卡：纯粹文献馆（literature）

| 项 | 内容 |
|---|---|
| 名字 | `@nexus/literature` |
| 一句话 | 纯粹的不可篡改组织情景记忆库与因果溯源检索馆：承载 `R223` 256 位 Bearer 外部机器事件入库、三层同心圆事项分类（企业五大业务职能域 × OCEL 2.0 七类多锚点对象 × 五大变更意图题材）、四层（`L1..L4`）因果溯源与人工现实反馈打标 |
| 2026-12-10 | T-0120（Wave 3 Slice 3A-BE）按设计 3A §2 & §4 落地 |
| 2026-12-11 | T-0125（Wave 5A-BE）落地 `0036` 三层同心圆事项分类体系、OCEL 2.0 多锚点对象、两级管理员分类校准与实时分面计数契约 |

## 职责

1. **`R223` 外部机器事件安全入库**：标准路径 `POST /api/v1/literature/ingest` 与兼容路径 `POST /api/event` 共用 `literatureIngestGuard`（按事件源签发 `nx_lit_` 256 位随机 Bearer 令牌、仅存 SHA-256 散列与前 14 位前缀、`timingSafeEqual` 恒时比对、零旧版静态 HMAC 三段票兼容、未授权 401 零读体、256 KiB 限体 413、行锁分钟/日限频 429、`(source, externalId)` 幂等、完整保留 UTF-8 中文并对正文、属性及可选 `objects` 递归过 `inspection.inspect` 9 类凭据脱敏或 422 拦截退还配额，首次入库同事务发射 `literature.telemetry.ingested`）。
2. **全站 `EventLog` 游标归卷与三层同心圆自动分类**：经 `listAfter` + `subscribe` + `@nexus/timers` 兜底轮询摄入全站事件，在事务外只读继承关联工程的门户业务域 `category`，按确定性关联键自动归卷、按偏序秩 `incident(5) > governance(4) > remediation(3) > evolution(2) > creation(1) > 载体跟随(0)` 单调升格变更意图题材，并自动提取挂接 `project / host / release / feedback / sandbox / ai_route / external` 七类 OCEL 2.0 多锚点对象。
3. **分面检索、`/why` 四层因果溯源、两级管理员分类校准与现实反馈打标**：支持按两级管理员可见范围查询 `GET /api/v1/literature/facets` 实时分面计数、按业务域（含 `__unclassified__`）/意图题材/锚点对象多维检索案卷（批量挂载 `objects`，零 N+1）、查阅 `L1_signal..L4_outcome` 四层溯源、两级管理员原位校准分类并置 `taxonomy_overridden = true` 锁定防覆盖，以及标注 `valid / false_positive` 现实反馈；仅在 `all` 与 `dev` 面挂载，纯 `prod` 面全部 13 条路由回 `404`。

## 公开接口

- `createLiteratureModule(deps)` → `{ bindings, ingestGuard, service }`
- `literatureContract`（11 条）& `literatureIngestContract`（2 条）：
  - `POST /api/v1/literature/ingest`、`POST /api/event`（`public` + `ingestGuard`）
  - `GET /api/v1/literature/facets`、`GET /api/v1/literature/cases`、`GET /api/v1/literature/cases/{caseId}`、`GET /api/v1/literature/cases/{caseId}/why`、`PUT /api/v1/literature/cases/{caseId}/feedback`、`PATCH /api/v1/literature/cases/{caseId}/taxonomy`（`user`）
  - `GET/POST /api/v1/literature/tokens`、`PATCH/POST rotate/DELETE /api/v1/literature/tokens/{tokenId}`（`admin`）

## 事件

- 发出：`literature.telemetry.ingested`、`literature.case.tagged`、`literature.case.taxonomy-updated`、`literature.token.{created,updated,rotated,revoked}`（`source = "literature"`）。
- 订阅：经 `EventLog.listAfter` 摄入全站已提交事件（自跳过 `literature.telemetry.ingested` 防重复建行；`literature.case.taxonomy-updated` 归档为 `L3_decision` 审计条目）。

## 拥有的表

- `literature_cursors`、`literature_source_tokens`、`literature_cases`、`literature_case_objects`、`literature_entries`、`literature_case_feedbacks`。

## 不做什么

- 零规则引擎、零 AI 模型外调（所有分类与多锚点提取均为 $O(1)$ 确定性契约映射）、零向任务队列或会话直接派单副作用。
- 本期人工打标仅做 `valid | false_positive` 留痕与筛选，**明确不做「连续 3 次误报自动停用规则」**。
