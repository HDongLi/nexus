# 提案：生产面建设与旧生产面退役

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-06 |
| 对应 | 产品负责人 2026-12-06 拍板（1.a / 2.a / 3）：优先完成生产面切片 P1–P5，以退役旧版生产面服务 |
| 状态 | 规格与设计阶段（Wave 1）：P1–P3 规格与设计、P5（AI 网关）规格与设计并行定稿；用户意见页（P2b，`R191`）已基于现成 `modules/feedback` 接口先行实现 |
| 决定 | [ADR 0002](../../adr/0002-模块解剖与契约管线.md)、[ADR 0004](../../adr/0004-视觉语言.md)、[ADR 0005](../../adr/0005-身份与会话的基线.md)、[ADR 0006](../../adr/0006-模块之间的三种关系.md)；常青规格落在 `docs/spec/{prod-auth,apps-portal,backup,ai-gateway}.md`；各切片契约、表、事件、界面设计落在同目录 `design-p*-*.md` |

## 为什么

开发面（`docs/changes/2026-11-26-dev-face/`）的核心垂直切片（身份会话、工程、人员与用户组、AI 会话与沙盒、任务队列、服务器与发布、Git 端点、工程删除、数据工单、工程文档、意见分拣、安检、数据地图、回执收件箱）已经全部落地并上线运行。但面向普通同事的**生产面**仍有关键缺口：

- 反向代理 `auth_request` 验票（`R176`）、企业 OIDC 单点登录与安全并号（`R178`、`R183`、`R184`、`R169`、`R141`）尚未落地；
- 应用大厅（`/apps`、`R177`、`R190`）与生产管理台（`/prod`、`R162`、`R194`）缺失，导致同事仍需访问旧版生产面；
- 生产数据与平台配置的自动/手动备份编排（`R195`、`R199`）未接入，`modules/data-map` 的 `BackupSource` 槽位仍处于「未接入备份」状态（`DM-50`、`B-050`）；
- AI 网关（`R145–R151`、`R153–R159`）尚未重建，旧生产面仍承载托管应用的模型代理与记账。

本变更按垂直切片补齐生产面内核能力，彻底退役旧版生产面服务，同时消除旧架构遗留的口令散列跨机同步（`B-004`）、回环免鉴权定时触发（`B-013`）、静默连败无告警（`B-050`）与同步阻塞探测（`B-012`）。

## 已确认的三项拍板（2026-12-06）

1. **决策 1.a（优先级：生产面退役优先）**：先完成生产面核心切片 **P1–P5**，尽快退役旧版生产面服务；已裁决进内核的开发面服务端预览（`preview-relay`：`C006`/`C007`/`C016`/`C017`/`C020`/`C022`/`C023`）、批量派单（`R003`）以及控制芯核（`b-core` 27 条内核路由）排在生产面之后推进。
2. **决策 2.a（定制面 `m` 路由取舍）**：
   - **保留进定制包（Track P6）**：腾讯云 COS 异地容灾（`R196–R198`）归入第一条客户线的定制扩展模块（`m`），不在通用内核中引入特定云厂商 SDK；扩展侧状态落库取代进程内存 `_dr_job`，保留手动触发纪律并通过只读接口/事件与 `modules/backup` 对接。Uptime-Kuma 存活状态视图（`R193`）同样作为可选定制扩展保留，不阻塞内核切换。
   - **在统一 OIDC 与单库生产面下退役**：跨机超管认领与通行码（`R166–R167`）、生产面担保开发面续登桥接（`R172–R175`）、整表带凭据导出（`R138`，与 `B-004` 相冲突）、跨机意见导出/写回（`R216–R217`，曾受 `B-047` 重放面约束）均随旧多机分家拓扑退役，不再重建。
3. **决策 3（`R046–R048` 延后裁决）**：`docs/parity/routes.csv` 中仅剩的 3 条 `unclear`（DSH 同源代理与 WebSocket 中继 `R046`、`R047`、`R048`）**保持延后、原样不动**，留待后续开发工作台页（dev page）建成后再由产品负责人拍板。本次变更不修改 `docs/parity/routes.csv` 与 `docs/parity/answers.json`。

## 切片总览与顺序

| 切片 | 内容 | 覆盖的旧路由与待办 | 规格与设计 | 状态 |
|---|---|---|---|---|
| **P1** | 生产认证闸（`auth_request`）、OIDC PKCE 单点登录、安全并号（`sso-absorb`）与开发/生产权限域隔离 | `R176`、`R178`、`R183`、`R184`、`R169`、`R141`、`R185`；`B-004`、`B-013`；任务书 §11 条款 8 | [规格：prod-auth.md](../../spec/prod-auth.md)<br>[设计：design-p1-auth.md](design-p1-auth.md) | Wave 1 定稿，待 Wave 2 实现 |
| **P2** | 应用大厅（`/apps`）、生产管理台（`/prod`）、工程应用入口元数据、边缘 nginx `auth_request` 模板接线与用户意见页联动 | `R161`、`R162`、`R177`、`R190`、`R191`、`R194`（意见后端 `R212–R215` 已在 `modules/feedback` 落地） | [规格：apps-portal.md](../../spec/apps-portal.md)<br>[设计：design-p2-apps.md](design-p2-apps.md) | P2b 用户意见页（Wave 1-A）并行实现中；其余待 Wave 2 |
| **P3** | 备份编排（工程声明数据路径热备与归档、平台注册表/配置本机备份、保留轮换、定时调度）、落库失败告警与接入 `data-map` `BackupSource` 槽位 | `R195`、`R199`、旧定时备份脚本（`workers.md`）；复接 `R200`（`nexus.data.json`）；`B-050`、`B-013`、`DM-50`、`DM-51` | [规格：backup.md](../../spec/backup.md)<br>[设计：design-p3-backup.md](design-p3-backup.md) | Wave 1 定稿，待 Wave 2 实现 |
| **P4** | 托管应用向平台投递任务入口（按应用令牌认证直调 `queue.enqueueInternal` 与判重键，退役 `.jsonl` 信箱与 5 分钟 SSH 拉取） | `R211`（`answers.json` 已裁决进内核；见 `docs/spec/queue.md`）；`B-013` | [规格：app-tasks.md](../../spec/app-tasks.md)<br>[设计：design-p4-app-tasks.md](design-p4-app-tasks.md) | 规格与设计定稿候选，待审查与 Wave 3 实现 |
| **P5** | AI 网关（上游渠道与路由配置、模型发现、单令牌探活、OpenAI 兼容流式代理、后台定时探活、事件驱动流式用量记账） | `R145–R151`、`R153–R159`（14 条 `kernel`）；`B-010`、`B-012`；任务书 G5、P10 | [规格：ai-gateway.md](../../spec/ai-gateway.md)<br>[设计：design-p5-ai-gateway.md](design-p5-ai-gateway.md)（由 W1-D 独立维护） | Wave 1 并行定稿，待 Wave 2 实现 |
| **Track P6（`m`）** | 第一条客户线定制包：腾讯云 COS 异地容灾手动推送与新鲜度状态（落库作业态）、可选 Uptime-Kuma 状态卡 | `R196–R198`、`R193`（定制 `m`） | 住在客户定制仓/扩展目录；通过 `modules/backup` 只读出口与 `backup.run.*` 事件对接 | 决策 2.a 保留，随 P3 落稳后对接 |

> 注：清点表（`docs/parity/routes.csv`）中部分相邻编号与旧文档简称易混淆，在此一并明晰：`R188`（`/shell` 桌面壳页）、`R189`（`/arch` 旧科普页）、`R179–R182`（桌面壳 OIDC 轮询与切换页）、`R186–R187`（已废弃的旧 OIDC 账号直授接口）、`R201–R210`（本机端离线快照与离线包）均已定为 `retire`，不重建；应用大厅页为 `R190`（`/apps`），生产管理台为 `R162`（`/prod`），用户意见页为 `R191`（`/feedback`）。

## 依赖关系与 Wave 2 并行计划

各切片契约冻结后，Wave 2 按互不相交的文件范围并行推进；数据库迁移序号（当前主干最新为 `0022_data_map.sql`）与 `pnpm contracts` 生成物在合并队列中串行顺延落号（`0023+`）：

```mermaid
flowchart LR
  P1B["P1 后端：identity OIDC + auth_request + faceMode"] --> P1F["P1 前端：登录 OIDC 按钮 + 人员页并号"]
  P2B["P2 后端：modules/portal 入口元数据与聚合"] --> P2F["P2 前端：/apps 大厅 + /prod 管理台"]
  P3B["P3 后端：modules/backup + data-map BackupSource 接线"] --> P3F["P3 前端：备份面板与 /data-map 亮灯"]
  P5B["P5 后端：modules/ai-gateway"] --> P5F["P5 前端：AI 网关管理面板"]
  P1B -. "边缘 nginx 模板共用 auth_request" .-> P2F
  P3B -. "备份面板可嵌入 /prod" .-> P2F
```

- **后端零循环依赖**：
  - P1 扩展 `modules/identity`（通过组合根回调读取 `projects` 的可见性判定，不反向 import `projects`）；
  - P2 新建 `modules/portal`（依赖 `projects`、`deploy`、`servers`、`event-log` 出口，不改动既有 `Project` 7 键契约）；
  - P3 新建 `modules/backup`（依赖 `projects`、`deploy`、`servers`、`data-map` 声明校验、`event-log` 出口；组合根将 `backup.service.backupSummaryOf` 注入 `data-map` 的 `BackupSource` 槽位，零反向依赖）；
  - P5 新建 `modules/ai-gateway`（独立模块，详见 `design-p5-ai-gateway.md`）。

## 不做什么

- 不重建桌面壳与开发者本机端专属通道（任务书 D-2：`R163`、`R170–R171`、`R179–R182`、`R188`、`R201–R210`、`R218–R219`）。
- 不做跨实例口令散列同步与跨机身份/意见桥接（`B-004`、`B-047`、决策 2.a：`R134`、`R138`、`R139`、`R166–R167`、`R172–R175`、`R216–R217`）。
- 不在通用内核中写死腾讯云 COS 或 Uptime-Kuma 等具体外部产品客户端（归 Track P6 定制扩展）。
- 不在任何路由上按回环/私网来源地址免鉴权（`B-013`），不在请求路径上执行同步子进程、同步文件 IO 或同步 HTTP 探测（`AGENTS.md` 铁律 10）。
- 不在本变更中裁决或实现 DSH 代理（`R046–R048`，决策 3 延后至开发工作台页建成后再议）。
