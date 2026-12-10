# 提案：常驻 OpenHands 适配器与新一代双通道 `/dev` 一体化研发工作台（Wave 1）

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-10 |
| 状态 | 规格与架构接缝定稿（Wave 1：Slice 1A 后端与契约 `T-0113` + Slice 1B 前端工作台与端到端 `T-0114`） |
| 依据 | [`docs/charter.md`](../../charter.md)（§2.1 G2/G3/G5/G6、§2.4 产品五原则、§3.3 P1–P12）、[`docs/adr/0004-视觉语言.md`](../../adr/0004-视觉语言.md)、[`docs/architecture/workspace.dsl`](../../architecture/workspace.dsl)（L2、L2-D、L3、E1-1）、[`docs/spec/ai-sessions.md`](../../spec/ai-sessions.md) |
| 设计文档 | [Slice 1A：常驻 OpenHands 适配器与后端接缝](design-1a-openhands.md)、[Slice 1B：双通道 `/dev` 一体化工作台](design-1b-devpage.md)、[任务卡](tasks.json) |

## 1. 核心理念：按需召唤 AI 施工算力，持续打磨确定性的共享工具

任务书 §2.4 确立了平台不可动摇的产品原则：**为做事的人服务，不做拟人化常驻「数字员工」，人始终在环上，敌人是防御性劳动**。围绕这一原则，Wave 1 在架构与体验上划定两条清晰的分界线：

1. **`Prod` 与 `Dev` 确定性解耦（`workspace.dsl` L2 / L2-D）**：
   - **`Prod`（生产面，`NEXUS_FACE_MODE=prod`）只跑确定性的共享 Web 工具与治理服务**：承载统一认证、应用大厅、数据热备、数据工单与 AI 网关中继；生产机**零开发代理、零沙盒进程、零代码改写不确定性**。
   - **`Dev`（开发面，`NEXUS_FACE_MODE=dev` / `all`）收敛全部探索问答与沙盒改码的不确定性**：工程管理员与获赋权协作者按需召唤 AI 施工算力，在隔离工作树中完成改码、同源实时预览核验、6 键完工回执确认、七步 CAS 合入裸仓与跨机七步原子发布，把 AI 的试探过程转化为确定性的可复用软件切片。
2. **以「确定性工程」为锚点收拢双通道研发体验**：
   - 现状下，开发者的日常闭环仍被拆散在 `/dev`（态势巡检面板）、`/sessions/$projectId`（会话与沙盒三栏页）、`/projects/$projectId/queue`（任务队列页）与 `/servers`（发布页）之间；每次从「探讨方案」切入「沙盒施工 → 预览验收 → 看回执 → 合入发版」都要跨多页跳转。
   - Wave 1 将核心研发体验统一收拢到以**具体工程为一级锚点**的新一代 `/dev` 双通道工作台：**通道一管「说」**（多主题长保留只读问答，探索清楚后一键转化为沙盒施工），**通道二管「做」**（A2A 风格阶段化施工工位看板，同屏闭环预览、6 键回执、两步确认合入/发布/废弃与默认折叠的无黑框结构化执行步骤流）。

## 2. 性能、体积与运行时方案：单实例本机回环常驻 OpenHands

在模型无关（G5 / P10）与国产大模型兼容（任务书 §11 条款 17）要求下，引入 **OpenHands（MIT 协议，模型无关的软件工程代理运行时）** 作为平台主力无头编码引擎，并采用**外部单份预装 + 本机回环常驻服务**方案，兼顾毫秒级响应与仓库轻量纯洁：

| 维度 | 架构裁决 | 解决的工程问题 |
|---|---|---|
| **体积与仓库边界** | OpenHands（约 300 MB Python 运行时与工具链）仅作为 **`Dev` 开发机宿主机单份预装外部环境**（由系统服务如 systemd 托管），**绝不进入 `nexus2` Git 仓库与 `node_modules`**；`Prod` 生产机**零安装、零磁盘与内存开销** | 保持 `nexus2` 纯 TypeScript 单仓极速安装、秒级 L0/L1 质量闸与纯净生产部署包 |
| **消除冷启动延迟** | 在 `Dev` 宿主机以**单实例本机回环常驻 `OpenHands Agent Server`**（监听 `127.0.0.1` 回环端口）运行；`modules/sessions` 通过零外部依赖的 `node:http` + `node:net` 进程内 HTTP/WebSocket 客户端桥直连（强制绕过系统 `HTTP_PROXY`/`HTTPS_PROXY`），按会话轻量创建或续接 `conversation` | **彻底消除每次拉起会话 2~5 秒的 Python 解释器与依赖加载冷启动**，实现百毫秒级会话唤醒与续聊 |
| **并发与资源统管** | 适配器自身不设旁路队列、不驻留失控后台线程（任务书 §11 条款 15）；全平台与单工程活跃并发统一由既有 `modules/sessions` 工程级配额（`SANDBOX_QUOTA` 缺省 2、`CHAT_QUOTA` 缺省 3）及 `modules/queue` 派发器槽位配额集中统管 | 算力水位可控、单点账本清晰，空闲或停止后立即释放远端执行槽位与临时检出目录 |
| **CI 零 Python 验证** | 严格遵循 `AGENTS.md`「真假同契约」（`A-27`）：提供录制样本契约单测与 Node 内存假 `OpenHands Agent Server` 集成测试 | Linux CI 与开发者本机无需安装任何 Python 环境即可 100% 跑绿 `pnpm verify` 与 E2E |

## 3. 切片划分与并行协作接缝

本变更拆为两张职责正交、文件范围零重叠（`scope_1A ∩ scope_1B = ∅`）的任务卡：

```mermaid
flowchart LR
  S1A["Slice 1A (T-0113): 常驻 OpenHands 适配器 + sourceSessionId/Skill/MCP 契约接缝"] -->|"pnpm contracts 冻结 @nexus/api-client"| S1B["Slice 1B (T-0114): 双通道 /dev 一体化工作台 + 无黑框步骤流 + E2E"]
```

| 切片 / 任务卡 | 归属范围（`scope`） | 核心交付物 |
|---|---|---|
| **Slice 1A（`T-0113`）** | `modules/sessions/**`、`modules/queue/**`、`apps/api/**`、`packages/api-client/**`、`packages/contracts/**` | `"openhands"` 适配器与 `127.0.0.1` 免代理 HTTP/WS 桥；`NEXUS_OPENHANDS_*` 配置与 `/probe` 探活；`AgentEvent` 全量映射、6 键回执协议注入、`conversation_id` 续接与 `interrupt`/`stop`；`sandboxes`/`queue_tasks` 可选 `sourceSessionId` 关联；`assistants` 向后兼容 `skills`/`mcpServers` 声明槽位与仓库 `AGENTS.md` + `.agents/skills/` 自动识别；迁移 `0030`；录制单测 + Node 内存假服务集成测试 + `pnpm contracts` |
| **Slice 1B（`T-0114`）** | `apps/web/**` | 新一代 `/dev` 三区双通道一体化工作台（`ProjectRail` + 通道一多主题问答与「按当前讨论新建沙盒施工」内联转化 + 通道二四阶段工位看板、同屏 `PreviewPanel`、6 键回执卡、两步确认合入/发布/废弃、默认折叠无黑框执行步骤流抽屉）；`/settings` OpenHands 助手表单项；`/sessions/$projectId` 共享无黑框视图与深链兼容；Playwright E2E 全矩阵 |

## 4. 明确范围边界与 Wave 4 预留待办

### 4.1 列入 Wave 4 的预留待办（本变更只留接缝，不写实现）

1. **面向外部自带 AI 客户端的统一 MCP 反向代理安全网关（Wave 4）**：允许开发者持受控令牌从外部 IDE / CLI 经统一安全网关调用平台能力。Wave 1 仅在 `assistants` 配置结构中预留标准化 `mcpServers`（`stdio` / `http` / `sse`）挂载声明，不建设入站 MCP 反向代理网关。
2. **系统管理员全局职能 Agent 拓扑编排画布（Wave 4）**：对应 `workspace.dsl` 中 `modules/cybernetics` 控制芯核规划的系统级职能拓扑与规则审批编排。Wave 1 仅通过 `assistants`（含 `adapter`、`model`、`skills`、`mcpServers`）与 `sourceSessionId` 因果链预留干净的数据接缝，不在本变更建设全局拓扑画布或常驻职能会话。

### 4.2 本变更明确不做的事

- **不触碰旧系统清点账本**：严禁修改 `docs/parity/routes.csv` 与 `docs/parity/answers.json`。
- **不向仓库引入 Python 代码或第三方 WS 运行时包**：`OpenHands` 不入仓；回环 HTTP/WS 客户端与测试假服务端均使用 Node 24+ 原生 `node:http` / `node:net` / `node:crypto` 实现，`pnpm-lock.yaml` 零新增外部依赖。
- **不突破安全与权限红线**：不在数据库中存储任何明文模型密钥或 MCP 密钥（严守 `design-04b` 待裁点 1 按环境变量名透传原则）；绝不允许工程仓库文件（如 `.mcp.json`）或非系统管理员配置宿主机 `stdio` 子进程；绝不开放回环地址免鉴权（`A-25`）。
- **不保留黑框终端心智**：不在 `/dev` 或 `/sessions/$projectId` 渲染任何仿终端黑框、ANSI 转义字节流或屏幕刮取视图，全部执行轨迹收敛为脱敏相对路径的结构化步骤卡片。
