# 模块卡：纯粹文献馆（literature）

| 项 | 内容 |
|---|---|
| 名字 | `@nexus/literature` |
| 一句话 | 纯粹的不可篡改历史档案馆与因果溯源检索库：承载 `R223` 256 位 Bearer 外部机器事件入库、四层（`L1..L4`）因果溯源与人工现实反馈打标 |
| 2026-12-10 | T-0120（Wave 3 Slice 3A-BE）按设计 3A §2 & §4 落地 |

## 职责

1. **`R223` 外部机器事件安全入库**：标准路径 `POST /api/v1/literature/ingest` 与兼容路径 `POST /api/event` 共用 `literatureIngestGuard`（按事件源签发 `nx_lit_` 256 位随机 Bearer 令牌、仅存 SHA-256 散列与前 14 位前缀、`timingSafeEqual` 恒时比对、零旧版静态 HMAC 三段票兼容、未授权 401 零读体、256 KiB 限体 413、行锁分钟/日限频 429、`(source, externalId)` 幂等、完整保留 UTF-8 中文并经 `inspection.inspect` 9 类凭据脱敏或 422 拦截，首次入库同事务发射 `literature.telemetry.ingested`）。
2. **全站 `EventLog` 游标归卷**：经 `listAfter` + `subscribe` + `@nexus/timers` 兜底轮询摄入全站事件，按四级确定性关联键自动归入文献案卷，时间线条目只追加、不可篡改。
3. **检索、`/why` 四层因果溯源与人工现实反馈打标**：支持按两级管理员权限多维检索案卷、查阅时间线与 `L1_signal` / `L2_judgment` / `L3_decision` / `L4_outcome` 四层溯源，并对案卷打 `valid` / `false_positive` 现实反馈标签；仅在 `all` 与 `dev` 面挂载，`prod` 面回 `404`。

## 公开接口

- `createLiteratureModule(deps)` → `{ bindings, ingestGuard, service }`
- `literatureContract` & `literatureIngestContract`：
  - `POST /api/v1/literature/ingest`、`POST /api/event`（`public` + `ingestGuard`）
  - `GET /api/v1/literature/cases`、`GET /api/v1/literature/cases/{caseId}`、`GET /api/v1/literature/cases/{caseId}/why`、`PUT /api/v1/literature/cases/{caseId}/feedback`（`user`）
  - `GET/POST /api/v1/literature/tokens`、`PATCH/POST rotate/DELETE /api/v1/literature/tokens/{tokenId}`（`admin`）

## 事件

- 发出：`literature.telemetry.ingested`、`literature.case.tagged`、`literature.token.{created,updated,rotated,revoked}`（`source = "literature"`）。
- 订阅：经 `EventLog.listAfter` 摄入全站已提交事件（自跳过 `literature.telemetry.ingested` 防重复建行）。

## 拥有的表

- `literature_cursors`、`literature_source_tokens`、`literature_cases`、`literature_entries`、`literature_case_feedbacks`。

## 不做什么

- 零规则引擎、零 AI 模型外调、零向任务队列或会话直接派单副作用。
- 本期人工打标仅做 `valid | false_positive` 留痕与筛选，**明确不做「连续 3 次误报自动停用规则」**。
