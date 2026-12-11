# 提案：文献馆（`modules/literature`）三层同心圆事项分类体系（OCEL 2.0 多锚点对象 × 企业五大业务职能域 × 五大变更意图题材）

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-11 |
| 状态 | 规格与任务卡定稿（Wave 5A：`T-0125` 后端迁移 `0036`、OCEL 2.0 多锚点与三层分类契约 → `T-0126` 前端 `/literature` 三层分面档案柜与端到端验证） |
| 依据 | [`docs/charter.md`](../../charter.md)、[`docs/adr/0004-视觉语言.md`](../../adr/0004-视觉语言.md)、[`docs/adr/0006-模块之间的三种关系.md`](../../adr/0006-模块之间的三种关系.md)、[`docs/adr/0008-事件日志游标与唤醒.md`](../../adr/0008-事件日志游标与唤醒.md)、[`docs/research/2026-12-11-speech-act-case-literature-survey.md`](../../research/2026-12-11-speech-act-case-literature-survey.md) |
| 前序衔接 | Wave 3（`T-0119..T-0122`，`@nexus/stalker` `8×8` 言行步协议核、`modules/stalker`、`modules/literature`、`modules/cybernetics`）、Wave 4（`T-0123` `0035_portal_app_category.sql` 门户企业业务域分组已合入 `main` @ `2fe1c57`） |
| 交付物 | [`design.md`](design.md)、[`tasks.json`](tasks.json) |

---

## 1. 背景与痛点诊断

Wave 3 落地的纯粹文献馆（`modules/literature`）确立了不可篡改的**组织情景记忆库（Organizational Episodic Memory，CoALA `[R29]`）**与 `L1_signal → L2_judgment → L3_decision → L4_outcome` 四层因果溯源底座；Wave 4（`T-0123`）则在应用门户 `portal_app_entries.category` 上确立了企业价值链五大业务职能域预设。但随着跨工程、跨节点、跨外部系统的历史案卷（`Case`）持续沉淀，当前扁平的检索视图暴露出三项结构性短板：

1. **单一扁平实体槽位无法表达跨多业务对象的真实事项（OCEL 2.0 多对象收敛与发散难题）**：
   - 现有 `literature_cases` 仅在主表上保存单值列（`project_id`、`host_node`、`feedback_item_id`、`sandbox_id` 等）。而在真实企业运行中，同一宗案卷往往同时横跨**所属工程、目标生产主机、关联用户意见单、隔离沙盒、特定发布单、AI 网关能力路由乃至外部合同或工单标识**（甚至同一案卷先后涉及多台节点或多次发布单）。按照 van der Aalst 在 *Object-Centric Process Mining (OCEL 2.0)* `[R37]` 中的经典论证，缺乏多对多类型化对象锚点会导致跨实体追溯断裂。
2. **检索入口停留在底层技术字段，缺少「企业业务职能域 × 变更意图题材」双层人类认知索引**：
   - 现有 `/literature` 仅支持按 `source`（模块名）、`severity`、`projectId` 与自由关键词过滤。企业管理者、业务负责人与工程管理员在复盘组织记忆时，直觉入口首先是**「这是哪块企业业务职能的事？」**（如 `产品与研发`、`销售与合同`、`生产与质量`、`财务与人力`、`运营与通用`），其次是**「这桩事属于哪类变更意图？」**（新建创设、常规演进、缺陷/违约纠偏、线上故障应急，还是权限与路由治理）。
3. **案卷外层业务表象与内层 `8×8` 言行步状态机、吸收马尔可夫指标尚未在档案柜同屏贯通**：
   - 底层 `@nexus/stalker` 已把所有异构事项同态投影到统一的 `8×8` 言行步状态转移矩阵与吸收马尔可夫基本矩阵 $N = (I_6 - Q)^{-1}$，但 `/literature` 案卷详情尚未将外层业务职能域、中层变更意图题材、OCEL 多锚点对象标签与内层言行步轨迹及期望剩余步数聚合呈现，也缺少供两级管理员原位校准自动分类并锁定审计留痕的治理闭环。

---

## 2. 核心目标与「三层同心圆事项分类模型」

本变更在不破坏四层正交无环架构（`modules/literature` 保持零规则引擎、零 AI 外调、零向队列/会话派单副作用）的前提下，把**「三层同心圆事项分类体系」**完整落地到 `modules/literature` 与前端 `/literature`：

```mermaid
flowchart TB
  subgraph OUTER["外层 · 企业五大业务职能域 (Porter 价值链 / APQC) × OCEL 2.0 七类多锚点对象"]
    DOM["business_domain：产品与研发 | 销售与合同 | 生产与质量 | 财务与人力 | 运营与通用 | <=32码点自定义 | 未归域('')"]
    OBJ["literature_case_objects：project | host | release | feedback | sandbox | ai_route | external"]
    subgraph MIDDLE["中层 · 五大变更意图题材 (5 Change Intent Genres) + 两级管理员校准锁"]
      GEN["intent_genre：creation(创设) | evolution(演进) | remediation(纠偏) | incident(应急) | governance(治理)"]
      LOCK["classifyCaseIntentGenre 单调升格偏序格 ⇄ PATCH .../taxonomy 人工校准置 taxonomy_overridden=true"]
      subgraph INNER["内层 · 统一商空间轨迹与四层因果溯源底座"]
        CORE["8×8 受守卫言行步轨迹 + 吸收马尔可夫 N=(I-Q)^(-1) 期望剩余步数 + L1..L4 /why 因果证据链 + 现实反馈打标"]
      end
    end
  end
```

1. **外层 · 企业业务职能域（Porter 价值链 / APQC）+ OCEL 2.0 多类型锚点对象**：
   - 新增关联表 `literature_case_objects`（`case_id`、`object_type`、`object_id`、`label`、`created_at`，复合主键/唯一约束 `(case_id, object_type, object_id)`），`object_type` 覆盖 `"project" | "host" | "release" | "feedback" | "sandbox" | "ai_route" | "external"` 七类锚点；同时支持 `R223` 外部入库显式传入 `objects?: [...]`（经 9 类凭据安检脱敏或 `422` 拦截）与 `EventLog` 游标消费器从全站领域事件自动提取多锚点对象。
   - `literature_cases` 新增 `business_domain text NOT NULL DEFAULT ''`：与门户 `portal_app_entries.category` 同构对齐五大企业价值链预设（**`产品与研发`**、**`销售与合同`**、**`生产与质量`**、**`财务与人力`**、**`运营与通用`**）及 `0..32` Unicode 码点自定义业务域。归卷时支持从 `R223` `attributes.businessDomain` 显式读取、在事务外只读继承关联工程的门户 `category`、或按信号来源确定性回退推导（研发会话/队列/发布默认 `产品与研发`，主机/监控/网关运维默认 `运营与通用`）。
2. **中层 · 五大变更意图题材（5 Change Intent Genres）与两级管理员校准闭环**：
   - `literature_cases` 新增 `intent_genre text NOT NULL DEFAULT 'evolution'`（严格五值枚举：`creation` 创设、`evolution` 演进、`remediation` 纠偏、`incident` 应急、`governance` 治理）与 `taxonomy_overridden boolean NOT NULL DEFAULT false`。
   - 纯函数分类器 `classifyCaseIntentGenre(...)` 按确定性优先级偏序格（`incident(5) > governance(4) > remediation(3) > evolution(2) > creation(1) > 载体跟随(0)`）在 `taxonomy_overridden === false` 时随新入卷事件自动单调演进（如常规 `evolution` 发布途中遭遇 `deploy.release.failed` 探活失败或 `kuma.service.down` 掉线，自动升格为 `incident`；`feedback.item.created` 开卷的 `remediation` 案卷不会因后续沙盒改码回退为 `evolution`）。
   - 新增 `PATCH /api/v1/literature/cases/{caseId}/taxonomy`（路由级 `user` + 用例层系统管理员或本工程管理员门禁）：支持校准 `businessDomain` 与/或 `intentGenre`，原子置 `taxonomy_overridden = true` 锁死防覆盖，并在同一事务内发射 `literature.case.taxonomy-updated` 审计事件。
3. **内层 · 多维分面检索、实时聚合计数与 100% 向后兼容契约**：
   - `GET /api/v1/literature/cases` 新增四个可选过滤参数：`businessDomain`、`intentGenre`、`objectType`、`objectId`；`LiteratureCaseSummary` 与 `/why` 响应直接内嵌 `businessDomain`、`intentGenre`、`taxonomyOverridden` 与批量查询拼装的 `objects`（零 N+1 查询）。
   - 新增 `GET /api/v1/literature/facets`（严格按调用者可见工程范围过滤）：实时返回 `totalCases`、`byBusinessDomain`、`byIntentGenre`、`byVerdict`、`byObjectType` 分面计数。
4. **前端 `/literature` 三层分面档案柜（`T-0126`）**：
   - 顶部第一层呈现**企业业务职能域分面导航**（五大价值链预设 + 自定义域 + 未归域实时计数），第二层呈现**五大变更意图题材筛选条**与活跃锚点胶囊；
   - 案卷列表与右侧详情区呈现 **OCEL 2.0 多锚点对象标签**（点击任一对象标签即可跨案卷反查该实体关联的全部历史案卷）、两级管理员原位**「分类校准」**面板、内层 **`8×8` 言行步轨迹与吸收马尔可夫 $N = (I_6 - Q)^{-1}$ 期望剩余步数摘要卡**，完整保留既有 `轨迹时间线`、`/why 因果溯源`、`现实反馈打标` 与 `外部信号源令牌` 抽屉。

---

## 3. 任务卡 DAG 与并行无冲突范围

```mermaid
flowchart LR
  BASE["main 基线 (2fe1c57): Wave 1..3 + T-0123 (0000..0035) 已合入"]
  T125["T-0125 (literature 后端与契约): 0036_literature_case_taxonomy.sql + OCEL 多锚点/三层分类/分面计数 + pnpm contracts"]
  T126["T-0126 (web 前端与 E2E): /literature 三层分面档案柜 + 8×8 轨迹/马尔可夫联动 + 原位分类校准 + literature-taxonomy.spec.ts"]
  BASE --> T125 --> T126
```

| 任务卡 | 依赖（`depends_on`） | 归属范围（`scope`） | 核心交付物 |
|---|---|---|---|
| **`T-0125`** | `[]` | `modules/literature/**`、`apps/api/drizzle/0036_literature_case_taxonomy.sql`、`apps/api/drizzle/meta/0036_snapshot.json`、`apps/api/drizzle/meta/_journal.json`、`apps/api/src/*literature*`、`apps/api/src/testing/wave3-stage.ts`、`packages/api-client/**` | 迁移 `0036_literature_case_taxonomy.sql`（`idx: 36`）、`literature_case_objects` 与三层分类纯函数/仓储/用例、`GET /api/v1/literature/facets` 与 `PATCH /api/v1/literature/cases/{caseId}/taxonomy`、门户 `category` 事务外只读继承、`pnpm contracts` 契约生成、单元/契约/集成测试 |
| **`T-0126`** | `["T-0125"]` | `apps/web/src/routes/literature.tsx`、`apps/web/src/components/literature/**`、`apps/web/src/lib/*literature*`、`apps/web/e2e/*literature*` | `/literature` 三层分面档案柜（第一层企业业务域导航、第二层五大变更意图题材过滤、OCEL 多锚点对象标签反查、两级管理员原位分类校准、内层 `8×8` 言行步轨迹与吸收马尔可夫 $N=(I-Q)^{-1}$ 期望剩余步数联动）、纯逻辑单测与 `literature-taxonomy.spec.ts` 端到端测试（`wave3-stalker-cybernetics.spec.ts` 零改动全绿） |

> [!IMPORTANT]
> **跨流并行防撞保证**：`T-0125` 复用 `compose-bindings.ts` 已挂载的 `literatureContract` 与 `contract-sources.ts` 既有注册，**零触碰** `apps/api/src/compose.ts`、`compose-bindings.ts`、`modules/portal/**` 与 `apps/web/**`；`T-0126` 严格收敛于 `*literature*` 前端与 E2E 文件，**零触碰** `app-sidebar.tsx` 与 `portal`，与并行推进的 Wave 4（`T-0124`）、Wave 5B（`T-0127..T-0128`）、Wave 5C（`T-0129..T-0130`）无业务文件冲突。

---

## 4. 非目标（本变更明确不做）

- **不打破纯粹文献馆无副作用铁律**：`modules/literature` 绝不引入规则引擎、绝不调用大模型猜测分类（所有推导均为 $O(1)$ 确定性契约规则）、绝不向队列或会话派发任务。
- **不反向修改 `modules/portal` 或 `modules/stalker`**：工程业务域继承仅由组合根 `apps/api/src/literature-module.ts` 通过 `@nexus/portal` 已公开的只读仓储接口注入；前端内层马尔可夫期望剩余步数遵循 `ADR-0006` 决定 6 在页面层组合既有 `GET /api/v1/stalker/metrics`。
- **不修改侧栏导航与旧系统清点账本**：`/literature` 已挂载于侧栏「开发」组，不触碰 `apps/web/src/components/app-sidebar.tsx`、`docs/parity/routes.csv` 与 `docs/parity/answers.json`。
- **不在纯 `prod` 面暴露任何文献馆路由**：全部 13 条文献馆路由（含新增 `/facets` 与 `/cases/{caseId}/taxonomy`）在 `NEXUS_FACE_MODE=prod` 下继续严格回 `404`，前端 `/literature` 在 `prod` 面 `beforeLoad` 立即重定向 `/apps` 且发出 `0` 条治理请求。
