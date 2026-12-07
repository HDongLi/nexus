# 提案：Phase 2A 开发者工作台与开发面内核收口

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-07 |
| 对应 | 生产面核心切片 P1–P5 已全部合入主干（`42456ee`）；按产品负责人 2026-12-06 决策 1.a，进入 Phase 2A：建设开发者工作台 `/dev` 并补齐开发面最后 2 项已定 `kernel` 能力（`preview-relay` 与 `R003` 批量派单） |
| 状态 | 规格与设计阶段：三份常青规格与三份可执行实现设计并行定稿，待审查后按零冲突范围派发实现 |
| 决定 | [ADR 0002](../../adr/0002-模块解剖与契约管线.md)、[ADR 0004](../../adr/0004-视觉语言.md)、[ADR 0005](../../adr/0005-身份与会话的基线.md)、[ADR 0006](../../adr/0006-模块之间的三种关系.md)、[ADR 0007](../../adr/0007-新建工程的耗时与预算例外.md)；常青规格落在 `docs/spec/{dev-workbench,preview-relay,batch-dispatch}.md`；各切片契约、表、事件、界面与任务拆解落在同目录 `design-d*-*.md` |

## 为什么

生产面 P1–P5（认证闸与 OIDC、应用大厅与生产管理台、备份编排、托管应用任务投递、AI 网关）已在主干落地。回顾开发面现状，工程、会话、沙盒、队列、服务器与发布、工程文档、数据工单、数据地图、回执收件箱等原子切片均已可用，但在**日常高频研发闭环**上还差最后三块拼图：

1. **开发工作流分散在 7 个页面之间**：开发者盯多个工程时需要在 `/projects`、`/sessions`、`/projects/$projectId/queue`、`/servers`、`/data-map`、`/receipts` 与 `/projects/$projectId/data` 之间来回切换，缺少一个高信息密度、低噪声的单一研发驾驶舱（对应旧系统 `R067` `/dev` 与 `R068` `/devface` 的核心页面能力，但彻底消除 3,000+ 行单页 HTML 与 `R118` `/api/tick` 跨模块耦合轮询债）。
2. **本机端退役后的服务端开发预览缺位**：任务书 D-2 明确退役桌面壳与开发者本机端后，原本由本机端承载的 7 条开发预览路由（`C006`/`C007`/`C016`/`C017`/`C020`/`C022`/`C023`，`docs/parity/answers.json` 中 `preview-relay` 已裁决进内核）尚未在服务端重建，开发者改完代码后无法在同源浏览器里一键起停、看日志、核对版本落后并打开开发版应用进行验收。
3. **跨工程批量派单尚未进入内核**：`R003`（`docs/parity/answers.json` 已裁决「进内核，做成通用的批量派单」）缺位，给多个工程下发同一类共性任务（如统一补齐健康检查、升级基础依赖、修正规范配置）时仍需逐工程进队列页重复提交。

本变更用三个松耦合切片完成开发面内核收口，全面延续零阻塞请求路径（铁律 10）、零回环免鉴权（`B-013`）、单向无环依赖（铁律 3）、唯一安全方案 `cookieSession`（ADR 0002）与统一视觉语言（ADR 0004）。

## 范围边界与已确认裁决（只读对照，不改清点表）

- **绝不修改 `docs/parity/routes.csv` 与 `docs/parity/answers.json`**：本变更仅以既有裁决为依据起草规格与设计。
- **`R046–R048`（DSH 同源代理与 WebSocket 中继）继续保持延后**：严格按产品负责人 2026-12-06 决策 3 保持 `unclear` 原样不动，待 `/dev` 开发者工作台建成并经实际使用评估后再由产品负责人拍板，不在本变更中设计或实现任何 DSH 路由与代理。
- **`R034`（开发侧强制对齐生产数据）归定制包 `m`**：`docs/parity/answers.json` 已将其判归第一条客户线定制包；服务端预览（D2）仅提供每工程隔离的本机预览数据根目录（`NEXUS_DATA_ROOT`），不在内核中重建 `sudo`/`ssh` 拉取生产数据的通道。
- **`R118`（`/api/tick` 聚合轮询路由）维持退役**：`docs/parity/routes.csv` 已判 `retire`；D1 工作台直接并行复用各领域既有读接口（含 `GET /api/v1/overview`、`GET /api/v1/projects`、`GET /api/v1/bindings`、`GET /api/v1/data-map` 与全局 `useReceiptInbox` 单例），不新建跨模块后端聚合接口。
- **控制芯核（`b-core` 27 条内核路由）不在 Phase 2A 范围**：排在后续独立立项推进。

## 切片总览

| 切片 | 内容 | 覆盖的旧路由与依据 | 常青规格与可执行设计 | 后端 / 前端形态 |
|---|---|---|---|---|
| **D1** | 开发者工作台 `/dev` 页（聚合工程态势、选中工程聚焦区、快速入队、沙盒/发布/数据/回执联动、D2/D3 零冲突扩展槽、`NEXUS_FACE_MODE=prod` 不挂载） | `R067`（`/dev`）、`R068`（`/devface`）、`R069`（静态构建承接）、承接 `R118` 轮询需求（不重建聚合路由） | [规格：dev-workbench.md](../../spec/dev-workbench.md)（`DW-01..DW-18`）<br>[设计：design-d1-dev-page.md](design-d1-dev-page.md) | **纯前端**（零新增后端路由，全复用 `@nexus/api-client` 与既有缓存键） |
| **D2** | 服务端预览中继 `modules/preview-relay`（开发分支/活跃沙盒只读快照起停、回环端口池分配、同源 HTTP/WS 反向代理中继 `/preview/{slug}/*`、版本落后核对、异步尾读日志、单飞与空闲超时自动清理、防 SSRF/CSWSH/会话 Cookie 泄漏） | `C006`、`C007`、`C016`、`C017`、`C020`、`C022`、`C023`（7 条已定 `kernel`）及原客户端反代/WS 桥能力（`workers.md`）；消除 `B-010`、`B-013`、`C006` 工程专名环境变量硬编码与 `C023` 静默 stash/分叉债 | [规格：preview-relay.md](../../spec/preview-relay.md)（`PR-01..PR-20`）<br>[设计：design-d2-preview-relay.md](design-d2-preview-relay.md) | 新建独立模块 `modules/preview-relay`（1 表 `preview_instances`、7 条 OpenAPI `user` 路由 + `/preview/{slug}/*` HTTP/WS 代理、4 类事件）+ 前端预览卡与日志抽屉 |
| **D3** | 多工程批量派单 `modules/batch-dispatch`（跨多个可见工程并发安全入队、严格 Zod 形状、每工程独立调 `queue.service.enqueueInternal`、部分失败逐项回报、安检拦截/脱敏处理、单批上限 20 与幂等判重键、`/dev` 联动批量派单对话框） | `R003`（`POST /api/agents/broadcast` 已定 `kernel`）；消除旧版直灌 tmux 会话、经理知情消息、仅管理员深藏入口与 `B-013` 回环免鉴权 | [规格：batch-dispatch.md](../../spec/batch-dispatch.md)（`BD-01..BD-13`）<br>[设计：design-d3-batch-dispatch.md](design-d3-batch-dispatch.md) | 新建独立零表模块 `modules/batch-dispatch`（0 张新表、1 条 OpenAPI `user` 路由、2 类事件）+ `/dev` 批量派单对话框 |

## 架构边界与依赖方向（零循环、守住红线）

```mermaid
flowchart LR
  D1FE["D1-FE: /dev 工作台与槽位"] --> D2FE["D2-FE: 预览控制卡与日志"]
  D1FE --> D3FE["D3-FE: 批量派单对话框"]
  D2BE["D2-BE: modules/preview-relay"] --> D2FE
  D3BE["D3-BE: modules/batch-dispatch"] --> D3FE
```

- **模块依赖严格单向无环（`pnpm run arch` 0 违规）**：
  - `modules/preview-relay` → `@nexus/projects`（仅出口的 `projects` 表 FK `ON DELETE CASCADE`、`projectRepoPath`、`DEFAULT_BRANCH`、`GitRunner`、`GitError`）、`@nexus/sessions`（仅出口的 `createArchiveExtractor`、`createProjectLocks`、`SandboxSnapshot` 类型）、`@nexus/event-log`、`@nexus/timers`、`@nexus/{db,http-kit,contracts}`。`projects`、`sessions`、`deploy`、`queue` 对 `preview-relay` 一无所知。
  - `modules/batch-dispatch` → `@nexus/queue`（仅出口的 `enqueueTaskRequest`、`enqueueInspectionSchema`、`prioritySchema`、`taskStatusSchema`、`toTask`、`QueueService` 类型）、`@nexus/event-log`、`@nexus/{http-kit,contracts}`；工程可见性经组合根注入 `canSeeProject` 回调。`modules/queue` 与既有 `queue-contract.test.ts` **一字不动**。
  - `apps/web` 只依赖 `@nexus/api-client`、`@nexus/contracts`、`@nexus/ui-kit`，绝不 import 任何 `modules/*`。
- **关键文件行数红线前置治理（基于 `main` `42456ee` 实测）**：
  - `apps/api/src/compose.ts` 当前 **386/400 行**：D2-BE 接线时将开发面尾部装配（`wirePreviewRelay` 等）拆入独立 `apps/api/src/preview-relay-module.ts` 并按需把现有开发面尾段或 `compose-dev-modules.ts` 抽出，保证 `compose.ts` 稳定低于 370 行；D3-BE 走独立 `apps/api/src/batch-dispatch-module.ts`（仅向 `compose.ts` 增约 5 行）。
  - `apps/api/src/config.ts` 当前 **392/400 行**：D2-BE 新增预览环境变量全部放进独立 `apps/api/src/config-preview-relay.ts`（遵循 `config-backup.ts` / `config-ai-gateway.ts` 先例），若合入时 `config.ts` 逼近 395 行则同步将 OIDC 校验辅助拆至 `apps/api/src/config-oidc.ts`（释放 ~120 行余量）；D3-BE 零新增环境变量，**不触碰 `config.ts`**。
  - `apps/web/src/lib/failure.ts` 当前 **385/400 行**：D2-FE 与 D3-FE 均**不修改 `failure.ts`**，各自在 `apps/web/src/lib/preview-relay.ts` 与 `apps/web/src/lib/batch-dispatch.ts` 中于 `explainFailure` 之上补充专属错误码映射（沿用 `apps/web/src/lib/app-tasks.ts` 先例）。
  - OpenAPI `securitySchemes` 严格维持唯一方案 `cookieSession`；D2 与 D3 全部 OpenAPI 路由均为 `user` 级并挂 `cookieSession`。
- **并行波次与串行合并点**：
  - **波次 A（可 3 路并行）**：`D1-FE`（纯前端）、`D2-BE`（`modules/preview-relay/**`）、`D3-BE`（`modules/batch-dispatch/**`）。其中 `D2-BE` 与 `D3-BE` 的业务代码零重叠，仅在合入主干的合并队列中串行同步共享接线文件（`apps/api/package.json`、`pnpm-lock.yaml`、`compose*.ts`、`contract-sources.ts`、`testing/{boot-options,kit}.ts`、`prod-auth-isolation.integration.test.ts`、`packages/api-client/**`）；且 `D3-BE` 零迁移文件，不会与 `D2-BE` 的 `0028_preview_relay.sql` 发生迁移号碰撞。
  - **波次 B（可 2 路并行）**：`D1-FE` 在 `/dev` 预留两个空槽位文件 `preview-slot.tsx` 与 `batch-dispatch-slot.tsx`，`D2-FE` 与 `D3-FE` 在各自后端合入后完全并行开发，互不触碰 `apps/web/src/routes/dev.tsx` 主体与 `app-sidebar.tsx`。

## 不做什么

- 不在本变更中裁决、设计或实现 `R046–R048`（DSH 代理与 WebSocket 中继）。
- 不修改 `docs/parity/routes.csv`、`docs/parity/answers.json` 或 `docs/changes/2026-12-06-prod-face/**`。
- 不重建本机端、桌面壳、离线同步、自动预览轮询、页面 HTML 注入横幅脚本（`nexus-banner.js`）或跨机生产数据拉取（`R034` 归定制包 `m`）。
- 不重建旧版 `R003` 的「直进 AI 会话 / tmux send-keys」「经理知情消息」「`agent_cards` 标签筛选」或任何按回环/私网 IP 免鉴权的后门（`B-013`）。
- 不改动 `modules/projects`、`modules/sessions`、`modules/queue`、`modules/deploy` 既有 OpenAPI 路由契约或数据库表结构，既有契约测试保持零回归。
