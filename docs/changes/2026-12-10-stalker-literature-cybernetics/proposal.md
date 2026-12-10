# 提案：四层正交任务追溯（`Stalker`）、纯粹文献馆（`Literature`）、去官僚化控制芯核（`Cybernetics`）、人话监控桥与名人堂占位（Wave 3）

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-10 |
| 状态 | 规格与架构接缝定稿（Wave 3：`T-0119` 协议底座与监控桥/名人堂占位 → `T-0120` 在途追溯与文献馆 → `T-0121` 控制芯核与跨面路由下发 → `T-0122` 前端界面与端到端） |
| 依据 | [`docs/charter.md`](../../charter.md)（§2.1 G1/G3/G5/G6、§2.4 产品五原则、§3.3 P1–P12、§11 实弹条款）、[`docs/adr/0004-视觉语言.md`](../../adr/0004-视觉语言.md)、[`docs/adr/0008-事件日志游标与唤醒.md`](../../adr/0008-事件日志游标与唤醒.md)、[`docs/architecture/workspace.dsl`](../../architecture/workspace.dsl)（`L3`、`D1`、`D1S`、`E1-6`、`E1-7`、`E1-8`） |
| 前序衔接 | Wave 1（[`2026-12-10-devpage-openhands`](../2026-12-10-devpage-openhands/proposal.md)，`T-0113..T-0114`，迁移 `0030` 已入主干）、Wave 2（[`2026-12-10-two-tier-admin-bridge`](../2026-12-10-two-tier-admin-bridge/proposal.md)，`T-0115..T-0118`，迁移 `0031`、`0032` 与 `modules/face-bridge` 全量代码已合入主干 `ed6ef16`） |
| 设计文档 | [设计 3A：`@nexus/stalker` 8×8 守卫转移矩阵协议包、`modules/stalker` 与 `modules/literature`](design-3a-stalker-and-literature.md)、[设计 3B：`modules/cybernetics`、跨面网关路由下发、`tools/kuma-bridge.ts` 与 `modules/hall` 及前端](design-3b-cybernetics-kuma-hall.md)、[任务卡](tasks.json) |

## 1. 背景与核心裁决：四层正交解耦、去公文包袱与去官僚化自动响应

旧系统将「在途任务球权追踪」「不可篡改历史归档」「自动化规则调度」「手工七类公文写信」与「事事人工审批」揉在同一团状态里，带来三重结构性痛点：① 开发者和代理被迫手工调 `POST /api/letters` 写公文信、又重复调 `POST /api/receipt` 交回执，产生大量防御性劳动（违背任务书 §2.4 第 5 条「敌人是防御性劳动」）；② 历史档案馆兼任活任务派单员与规则触发器，模块互相反向调用形成隐式超级总线；③ 所有自动修复动作不分轻重一律停在审批门槛前，日常故障排障反而被官僚流程拖慢。

经产品负责人 4 轮对焦拍板，Wave 3 确立**四层正交解耦架构**——既作为平台自身的治理中枢，也作为日后任意托管业务工程接入「任务追溯 / 档案库 / 规则流」的标准参考范例：

1. **`packages/stalker`（`@nexus/stalker` · 零业务依赖通用任务追溯协议与 8×8 守卫状态转移矩阵核）**：
   - 纯 TypeScript + Zod 实现，零数据库、零网络、零业务模块反向依赖，底层传输生命周期兼容 A2A，平台内核模块与未来独立业务子工程均可直接引入。
   - 以声明式 **8×8 布尔状态转移矩阵 `STALKER_TRANSITION_MATRIX`（$A \in \{0,1\}^{8\times 8}$，有序状态基：`opinion, query, request, directive, pledge, report, declare, expired`）+ 三维组织方向与权限切片（`up | peer | down | clock`，其中 `declare` 列仅对权威向下切片 `down` 与平台机械核验闸开放）+ 五元组守卫状态 $S_t = (x_t, b_t, d_t, k_t, h_t)$** 为唯一真源：机械锁死 `A[Op,Op]=0`（禁口水对喷）、`A[Pl,Dc]=0`（禁跳过汇报核验自判完结）、`A[Pl,Pl]=0`（禁原地重发承诺自刷死线，延期须经 `Pl→Rq→Dr→Pl`）、`A[Rq,Pl]=0`（禁未获批指令前擅自立约）、`Dc` 行全零封存吸收，以及连续提问守卫 $k_t < 2$、分形拆解/转呈/返工跳数守卫 $h_t < H_{\max}$ 与死线违约边 $d_t \le 0 \to \text{expired}$（永久锁死 `breachedAt` 违约事实并允许上级 `Dr`/`Dc` 救援收口）。
   - 同时融合既有 **6 键完工回执载荷** 自动推导，并提供零外部依赖的纯数学吸收马尔可夫分析函数 **`computeMarkovAbsorptionMetrics(transitions)`**（6×6 部分主元高斯消元求解基本矩阵 $N = (I - Q)^{-1}$、期望剩余结案步数 $\mathbf{t} = N\mathbf{1}$ 与办结/超期违约吸收概率矩阵 $B = NR$，奇异或空样本安全回退），为 `Stalker` 与 `Literature` 提供实证可预测性指标。
2. **`modules/stalker`（`@nexus/stalker-module` · 平台在途任务球权计分牌与死线吹哨人）**：
   - **严守「只做权威球权计分牌与超期吹哨人，绝不当派单邮差」边界**：绝不直接 import 或调用 `sessions`、`queue`、`deploy`、`face-bridge`、`feedback`、`cybernetics` 投递任务，彻底杜绝循环依赖与超级总线。
   - 经 `EventLog` 升序游标（[`ADR 0008`](../../adr/0008-事件日志游标与唤醒.md) `listAfter` + `subscribe` + `@nexus/timers` 兜底轮询）自动消费平台真实动作（提意见、入队列、沙盒就绪、6 键回执落库、合入/废弃、发布成功、监控恢复）并机械映射为 `@nexus/stalker` 言语行为步进；**正式退役旧版 `POST /api/letters` 手工写信与重复 `POST /api/receipt`**（统一收口至既有 `POST /api/v1/receipts`）。
   - 暴露「待我接球 `my-ball`」「工程在途追溯」「超期悬空榜」只读查询与一条受控扩展步进登记口；通过 `@nexus/timers` 定时扫描 `deadlineAt < now` 的未结项，原子 CAS 翻为 `expired` 并同事务发出 `stalker.item.overdue` 吹哨事件。
3. **`modules/literature`（`@nexus/literature` · 纯粹的不可篡改历史档案馆与因果检索库）**：
   - 彻底剥离活任务球权与规则调度：**零规则引擎、零 AI 调用、零外部派单副作用**。
   - 承载 **`R223` 外部机器事件入库**（标准路由 `POST /api/v1/literature/ingest` 与兼容路由 `POST /api/event` 共用守卫）：沿用 `app-tasks` 成熟范式按源签发 `nx_lit_` 前缀 256 位高熵随机 Bearer 令牌（库内仅存 SHA-256 摘要，**零旧版静态 HMAC 三段票兼容**），强制 `(source, externalId)` 幂等键、完整保留 UTF-8 中文，并经 `inspection.inspect` 执行 9 类凭据同步脱敏/拦截。
   - 经 `EventLog` 游标摄入全站领域事件、回执事件、人工现实反馈、`stalker` 步进/超期与 `R223` 遥测，按确定性关联键自动归入**文献案卷（Archive Cases）**；支持两级管理员按权限检索、查看案卷时间线与 `/why` L4 因果溯源，并对案卷打 **`valid`（有效处置）/ `false_positive`（误报噪音）** 现实反馈标签（**本期仅做打标留痕，明确不做「连续 3 次误报自动停规则」**）。
4. **`modules/cybernetics`（`@nexus/cybernetics` · 去官僚化的版本化规则、三道熔断与自动响应调度器）**：
   - **严守「人在环上 ≠ 事事审批」铁律**：常规排障动作在三道防循环硬熔断（① 同指纹冷却窗缺省 30 分钟 ② 因果跳数 `hop <= 3` ③ 同卷/同对象在途互斥）护栏内**直接自动执行**；**唯一默认生成待确认单、需系统管理员两步确认的动作是「修改 `ai-gateway` 模型路由表」**（以及规则显式声明 `requireApproval: true` 的高危项）。
   - **生产掉线自动排障闭环**：`tools/kuma-bridge.ts`（连续 2 次失败防抖 + 同机 Kuma 不可达或 `>= 3` 服务同掉合并为 1 条「某生产服务器连接中断」事件 + 恢复带时长自动结案）上报**整机离线**时仅归卷告警系统管理员、**绝不派代码沙盒**；上报**单工程服务连续掉线**时，过 30 分钟冷却与在途互斥熔断后自动调 `queue.service.enqueueInternal` 唤醒 `Dev` 机 OpenHands 隔离沙盒定位原因、在沙盒分支提交候选修复并交 **`status: "blocked"` 带结构化 `asks` 的 6 键回执**（使队列任务停在 `waiting` 保活沙盒，**零侵入 `modules/queue` 即阻断自动合入与 `autoRelease` 裸发 `Prod`**）→ `stalker` 自动将球切给工程管理员在 `/dev` 预览、两步确认合入并执行七步发布 → Kuma 探测恢复后自动经两步过闸归入 `declare` 结案。
   - **跨面修改 `Prod` 机 `ai-gateway` 模型路由表闭环**：衔接 Wave 2 `T-0117` `modules/face-bridge` 机间 HMAC-SHA256 签名与防重放通道，`Prod` 机 `ai-gateway` 健康异动与路由快照异步同步至 `Dev`，系统管理员在 `Dev` 对路由切换确认单执行两步确认批准（CAS `pending → executing → approved` 记真实 `actorId`）后，经 `face-bridge` 签名下发目标 `Prod` 机调用 `aiGateway.service.upsertRoute` 即时生效，并回写文献馆核销。
5. **`modules/hall`（`@nexus/hall` · 名人堂极简占位）**：
   - 按产品负责人裁决，仅建极简合规模块骨架与只读状态占位路由，无提名/投票复杂表与后台收卷定时器，过全部质量闸，留待日后业务想透再扩。

## 2. 切片顺序、任务卡 DAG 与正交 `scope`（`T-0119..T-0122`，迁移 `0033..0034`）

Wave 2 全量代码（`T-0115..T-0118`，占用迁移 `0031_two_tier_admin.sql`、`0032_cross_face_bridge.sql`）已合入 `main`（`ed6ef16`）。本变更从任务号 **`T-0119`** 起、数据库迁移从 **`0033`** 起线性顺延：

```mermaid
flowchart LR
  MAIN["main 基线 (ed6ef16): Wave 1 + Wave 2 (T-0113..T-0118, 0030..0032) 已全量落地"]
  T119["Slice 3-0 (T-0119): @nexus/stalker 8×8 矩阵核 + tools/kuma-bridge.ts + modules/hall 占位<br/>(零 apps/api 冲突)"]
  MAIN --> T119
  MAIN --> T120["Slice 3A-BE (T-0120): 0033 迁移 + modules/stalker + modules/literature + hall 挂载与契约"]
  T119 --> T120
  T120 -->|"0033 → 0034 顺序迁移"| T121["Slice 3B-BE (T-0121): 0034 迁移 + modules/cybernetics + face-bridge 网关路由下发与契约"]
  T121 -->|"冻结 Wave 3 全部契约"| T122["Slice 3-FE (T-0122): 待我接球(含马尔可夫预测) + 文献馆(/why/打标) + 控制芯核前端与 E2E"]
```

| 任务卡 | 依赖（`depends_on`） | 归属范围（`scope`） | 正交与并行收益 |
|---|---|---|---|
| **`T-0119`（8×8 矩阵协议核、监控桥与名人堂占位）** | `[]` | `packages/stalker/**`、`tools/kuma-bridge*.ts`、`modules/hall/**` | **零 `apps/api`、零迁移、零 `apps/web` 重叠**，独立构建并跑绿 `L0`/`L1` |
| **`T-0120`（在途追溯与文献馆后端）** | `["T-0117", "T-0119"]` | `modules/stalker/**`、`modules/literature/**`、`modules/hall/**`、`apps/api/**`、`packages/api-client/**`、`packages/contracts/**` | 在 `0032` 之上落地迁移 **`0033_stalker_and_literature.sql`**、`modules/stalker`（含马尔可夫统计接口）、`modules/literature`（含 `R223` `POST /api/event` 守卫）及 `modules/hall` 组合根接线并生成契约；**零触碰 `apps/web/**`** |
| **`T-0121`（控制芯核与跨面网关路由下发后端）** | `["T-0120"]` | `modules/cybernetics/**`、`modules/face-bridge/**`、`apps/api/**`、`packages/api-client/**`、`packages/contracts/**` | 落地迁移 **`0034_cybernetics_and_gateway_bridge.sql`**、`modules/cybernetics`（版本化规则、三道熔断、自动派单与两阶段 CAS 待确认单）及 `face-bridge` 跨面 `ai-gateway` 遥测同步与路由签名下发；**零触碰 `modules/ai-gateway` 内部表与 `apps/web/**`** |
| **`T-0122`（Wave 3 前端工作台与端到端）** | `["T-0118", "T-0121"]` | `apps/web/**` | 落地 `/stalker`（待我接球活任务雷达 + 吸收马尔可夫步数/违约率预测）、`/literature`（多维检索 + 时间线 + `/why` + 有效/误报打标 + 事件源令牌抽屉）、`/cybernetics`（规则版本 + 熔断审计 + `ai-gateway` 路由切换确认单）与 Playwright E2E |

## 3. 单向依赖与工作区包命名铁律

1. **严格无环单向依赖（`apps → modules → packages`）**：
   - `packages/stalker`（包名 `@nexus/stalker`）仅依赖 `zod`，不依赖任何 `modules/*` 或 `apps/*`。
   - 为避免与 `packages/stalker`（`@nexus/stalker`）在 pnpm workspace 中发生同名包冲突，`modules/stalker/package.json` 的包名定为 **`@nexus/stalker-module`**（目录名仍为 `modules/stalker`，OpenAPI 模块契约名与 `EventLog` 事件 `source` 仍为 `"stalker"`）。
   - `modules/stalker` 仅依赖 `@nexus/stalker`、`@nexus/event-log`、`@nexus/timers`、`@nexus/db`、`@nexus/http-kit`、`@nexus/contracts`；工程可见性经组合根窄函数注入，**零业务模块反向耦合**。
   - `modules/literature` 仅依赖 `@nexus/event-log`、`@nexus/timers`、`@nexus/db`、`@nexus/http-kit`、`@nexus/contracts`；9 类凭据检查件 `inspect` 与工程可见性经组合根注入。
   - `modules/cybernetics` 仅经组合根窄端口调用 `queue.enqueueInternal`、`faceBridge.dispatchAiGatewayRoute` / `listGatewaySnapshots`、`aiGateway.upsertRoute`（一体模式本机网关）与只读查询，下游模块对 `cybernetics` **零反向感知**。
2. **双面部署隔离（`NEXUS_FACE_MODE`）**：
   - `stalker`、`literature`、`cybernetics` 均为研发与治理中枢模块，仅在 `all` 与 `dev` 模式挂载并启动后台游标/定时器；纯粹 `prod` 模式（`NEXUS_FACE_MODE=prod`）下不启动其后台循环且全部路由（含 `POST /api/event`）统一返回 `404`。
   - `modules/hall` 的只读占位状态路由无副作用，在 `all`、`dev`、`prod` 均可安全挂载；`face-bridge` 新增的 `POST /api/v1/bridge/m2m/ai-gateway-routes` 挂载于 `prod` 与 `all` 面，承接来自 `Dev` 的签名路由变更指令。

## 4. 本变更明确不做的事

- **不触碰旧系统清点账本**：严禁修改 `docs/parity/routes.csv` 与 `docs/parity/answers.json`。
- **不保留手工写七类公文信与旧版静态验签**：不实现 `POST /api/letters`、不实现重复的 `POST /api/receipt`、不兼容旧版静态 HMAC 三段票。
- **不做「连续 3 次误报自动停用规则」**：产品负责人已明确裁决本期仅在文献馆提供人工 `valid` / `false_positive` 现实反馈打标与检索留痕，不自动联动停用控制芯核规则。
- **绝不跳过人自动向 `Prod` 发布代码，绝不在整机离线时盲派代码沙盒**：控制芯核自动唤醒的 OpenHands 沙盒只负责在隔离分支定位故障、准备修复提交并交 6 键回执，预览、合入与跨机七步发布必须由工程管理员在环执行。
- **不做复杂名人堂业务与 Wave 4 全局拓扑画布**：`modules/hall` 仅做极简合规骨架占位；外部 MCP 反向代理网关与系统级多 Agent 编排画布留归 Wave 4，不在本变更实现；全仓 `pnpm-lock.yaml` 零新增第三方运行时 npm 依赖。
