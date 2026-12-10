# 设计 3A：8×8 守卫状态转移矩阵协议包（`@nexus/stalker`）、在途任务球权计分牌（`modules/stalker`）与纯粹文献馆（`modules/literature`）

| 项 | 内容 |
|---|---|
| 所属提案 | [`proposal.md`](proposal.md)（Wave 3 / Slice 3-0 & Slice 3A-BE） |
| 任务卡 | `T-0119`（`packages/stalker` 8×8 矩阵协议核与马尔可夫指标）、`T-0120`（`0033` 迁移 + `modules/stalker` + `modules/literature` + 组合根接线与契约） |
| 主干基线 | `ed6ef16`（Wave 1 `0030` + Wave 2 `0031`/`0032` 两级管理员与 `modules/face-bridge` 已全量合入） |
| 架构视图对齐 | [`docs/architecture/workspace.dsl`](../../architecture/workspace.dsl) `L3`、`D1`（七类信三维行为语法与 8×8 状态转移网）、`D1S`（`Stalker` 中心监控、A2A 分层与马尔可夫追溯）、`E1-6`（文献馆归卷、检索与人工现实反馈打标） |
| 关联决策与规格 | [`docs/charter.md`](../../charter.md)（§2.4、§3.3 P3/P4/P6/P7/P11）、[`docs/adr/0008-事件日志游标与唤醒.md`](../../adr/0008-事件日志游标与唤醒.md)、[`modules/event-log/module.md`](../../../modules/event-log/module.md)、[`modules/sessions/module.md`](../../../modules/sessions/module.md)、[`modules/app-tasks/module.md`](../../../modules/app-tasks/module.md) |

---

## 1. 第一层：`packages/stalker`（`@nexus/stalker` · 8×8 守卫状态转移矩阵与吸收马尔可夫协议核）

### 1.1 包边界与定位

`packages/stalker` 是完全脱离具体业务模块、架在底层容器执行协议（A2A：`submitted / working / input-required / completed / failed`）之上的**零业务依赖智能体三维协作与任务追溯协议基础包**：

- **包名与导出**：`packages/stalker/package.json` 的 `"name"` 固定为 **`"@nexus/stalker"`**，`"exports": { ".": "./src/index.ts", "./package.json": "./package.json" }`。
- **零反向与零 I/O 依赖**：`dependencies` **仅含 `"zod": "^4.6.7"`**（`devDependencies` 仅含 `"vitest": "5.1.1"`，严禁声明 `"typescript"`）。不引入 `@nexus/db`、不碰网络与文件系统、不依赖任何 `modules/*` 或 `apps/*`（受 `packages/config/dependency-cruiser.mjs` 的 `packages-reach-nothing-up` 强制保护，前后端与任意业务子工程均可直接引用）。
- **语法铁律**：严守 `erasableSyntaxOnly` 与 `verbatimModuleSyntax`，全部类型使用字符串字面量联合与 `as const` 元组，相对导入写全 `.ts` 后缀。

### 1.2 有序八态基、三维方向切片与五元组守卫状态 $S_t = (x_t, b_t, d_t, k_t, h_t)$

1. **有序八态基（6 个在途行为态 + 2 个吸收/违约边界态）**：
   索引 `0..7` 严格固定为：
   $$X = [\underbrace{\text{opinion}, \text{query}, \text{request}, \text{directive}, \text{pledge}, \text{report}}_{6\text{ 个在途瞬态 } T\,(0..5)},\; \underbrace{\text{declare}, \text{expired}}_{2\text{ 个吸收/违约态 }(6..7)}]$$
   - `0: opinion`（`Op` · 意见）：外部或平级输入诉求、反馈或观点；
   - `1: query`（`Qu` · 提问）：求证事实或澄清指令边界；
   - `2: request`（`Rq` · 请示）：超权或遇分歧带不少于 2 个候选方案向上级请求裁决；
   - `3: directive`（`Dr` · 指令）：上级或调度器向下级下达目标与期限（含分形拆解子指令与打回返工）；
   - `4: pledge`（`Pl` · 承诺）：执行方接令立约，**强制挂载有限死线 $d_t$**；
   - `5: report`（`Rp` · 汇报）：交付客观事实、证据或 6 键回执结果；
   - `6: declare`（`Dc` · 宣告）：权威向下切片或机械核验闸落锤（`resolution: "completed" | "rejected"`），本卷永久封存闭合；
   - `7: expired`（`Ex` · 超期违约）：任意在途态死线 $d_t \le 0$ 时由时钟算子触发的违约态，消灭静默挂起。
   - *注*：外部监控/探针遥测信号（`telemetry`）在协议边缘通过纯函数 `deriveStepsFromTelemetry` 投射为上述八态基动作（异常开卷投射为 `opinion`/`directive`，恢复绿灯经机械核验闸投射为 `declare`），不污染 8×8 核心代数基。

2. **三维组织方向与权限切片（`StalkerDirection = "up" | "peer" | "down" | "clock"`）**：
   - `"peer"`（横向 `↔`）：外部来源或平级协同交互（可发 `opinion`、`query`、`pledge`、`report`）；
   - `"up"`（向上级权威 `↑`）：下级执行方向上级汇报或请示（可发 `opinion`、`query`、`request`、`pledge`、`report`）；
   - `"down"`（向下级执行 `↓` / 机械核验闸）：上级权威答复/派令或平台机械核验闸（沙盒合入、七步发版成功、监控恢复绿灯、无改码核验通过）向下裁决（可发 `opinion` 澄清答复、`query`、`directive`、**`declare`**；**`declare` 列严禁对 `"up"` 或未过核验闸的 `"peer"` 开放**，防止执行方自判完结）；
   - `"clock"`（死线时钟算子）：仅系统死线巡检器在 $d_t \le t_{\text{now}}$ 时可触发 `→ expired`，任何用户或代理请求传 `"clock"` 一律拒绝。

3. **五元组守卫状态 $S_t = (x_t, b_t, d_t, k_t, h_t)$（`packages/stalker/src/types.ts`）**：
   ```ts
   export const STALKER_MATRIX_STATES = [
     "opinion", // 0: Op
     "query", // 1: Qu
     "request", // 2: Rq
     "directive", // 3: Dr
     "pledge", // 4: Pl
     "report", // 5: Rp
     "declare", // 6: Dc
     "expired", // 7: Ex
   ] as const;
   export type StalkerMatrixState = (typeof STALKER_MATRIX_STATES)[number];
   export type StalkerDirection = "up" | "peer" | "down" | "clock";
   export type StalkerStatus = "open" | "working" | "blocked" | "completed" | "rejected" | "expired";
   export type StalkerResolution = "completed" | "rejected";

   export interface StalkerGuardTuple {
     /** x_t：当前八态基位置 */
     state: StalkerMatrixState;
     /** b_t：当前唯一球权持有方（declare 态恒为 kind: "none"） */
     ballWith: StalkerBallHolder;
     /** d_t：当前步骤死线 ISO 时间戳（pledge 态必非空；declare 态恒为 null） */
     deadlineAt: string | null;
     /** k_t：连续提问计数器（初值 0，守卫 k_t < 2，转入非 query 态立即归零） */
     queryStreak: number;
     /** h_t：纵向转呈 / 分形拆解 / 打回返工累计跳数（初值 0，守卫 h_t < maxHops，缺省上限 3） */
     hopCount: number;
     /** H_max：跳数硬上限（1..5，缺省 3） */
     maxHops: number;
     /** 首次触发 expired 时永久锁死的违约时间戳；即使后续被上级 Dr/Dc 救援收口也永不擦除 */
     breachedAt: string | null;
     /** declare 终态结论（未封存时为 null） */
     resolution: StalkerResolution | null;
   }
   ```
   由五元组机械派生的工作台展示态 `{ status, lastAct: state, ballWith, expectedNext, deadlineAt, isTerminal }` 映射为：
   - `state === "declare"` → `status: resolution ?? "completed"`，`isTerminal: true`，`expectedNext: []`；
   - `state === "expired"` → `status: "expired"`，`isTerminal: false`（保留违约告警高亮，允许上级 `down` 切片执行 `Dr` 救援派令或 `Dc` 收口）；
   - `state === "pledge"` → `status: "working"`，`isTerminal: false`；
   - `state === "query" || state === "request"`（或 `report` 带 `outcome === "failed"`）→ `status: "blocked"`，`isTerminal: false`；
   - `state === "opinion" || state === "directive"`（或 `report` 带 `outcome === "done"` 待人工预览合入）→ `status: "open"`，`isTerminal: false`。

### 1.3 声明式 8×8 布尔状态转移矩阵 `STALKER_TRANSITION_MATRIX`（唯一真源）

`packages/stalker/src/matrix.ts` 以字面量二维常量锁死 $A \in \{0,1\}^{8\times 8}$（行 = 当前态 $x_t$，列 = 下一态 $x_{t+1}$，顺序严格为 `[Op, Qu, Rq, Dr, Pl, Rp, Dc, Ex]`）：

```ts
// packages/stalker/src/matrix.ts
// 列序:               Op  Qu  Rq  Dr  Pl  Rp  Dc  Ex
export const STALKER_TRANSITION_MATRIX: readonly (readonly (0 | 1)[])[] = [
  /* 0: opinion   */ [0,  1,  1,  1,  1,  1,  1,  1],
  /* 1: query     */ [1,  1,  1,  0,  0,  1,  0,  1],
  /* 2: request   */ [0,  1,  1,  1,  0,  0,  1,  1],
  /* 3: directive */ [0,  1,  1,  1,  1,  1,  1,  1],
  /* 4: pledge    */ [0,  1,  1,  1,  0,  1,  0,  1],
  /* 5: report    */ [0,  1,  1,  1,  0,  0,  1,  1],
  /* 6: declare   */ [0,  0,  0,  0,  0,  0,  0,  0],
  /* 7: expired   */ [0,  0,  0,  1,  0,  0,  1,  0],
] as const;
```

| 当前态 $x_t$ \ 下一态 $x_{t+1}$ | `Op` | `Qu` | `Rq` | `Dr` | `Pl` | `Rp` | `Dc`（仅 `down`/核验闸） | `Ex`（仅 `clock` $d_t \le 0$） | 多分支语义与零元机械禁令说明 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| **`0: Op`（意见）** | **`0`** | `1` | `1` | `1` | `1` | `1` | `1` | `1` | **`A[Op,Op]=0` 禁口水对喷**；可提问澄清、向上请示、接纳下指令、直接立约承诺、事实汇报或权威宣告接纳/驳回 |
| **`1: Qu`（提问）** | `1` | `1`* | `1` | `0` | `0` | `1` | `0` | `1` | `Qu → {Op, Qu(k<2), Rq, Rp}`：连问守卫 **$k_t < 2$**，满 2 问仍不明必须升格 `Rq` 请示或交事实 `Rp` |
| **`2: Rq`（请示）** | `0` | `1`* | `1`† | `1` | **`0`** | `0` | `1` | `1` | **`A[Rq,Pl]=0` 禁未获批指令前擅自立约**；`Rq → {Qu(k<2), Rq(h<maxHops), Dr, Dc}` |
| **`3: Dr`（指令）** | `0` | `1`* | `1` | `1`† | `1` | `1` | `1` | `1` | `Dr → {Qu, Rq, Dr(h<maxHops), Pl, Rp, Dc(上级撤令)}` |
| **`4: Pl`（承诺）** | `0` | `1`* | `1` | `1`† | **`0`** | `1` | **`0`** | `1` | **双零元红线：`A[Pl,Pl]=0` 禁原地刷死线（延期必走 `Pl→Rq→Dr→Pl`）、`A[Pl,Dc]=0` 禁跳过汇报核验自判完结**；`Pl → {Qu, Rq, Dr(拆解子指令), Rp}` |
| **`5: Rp`（汇报）** | `0` | `1`* | `1` | `1`† | `0` | `0` | `1` | `1` | `Rp → {Qu(k<2), Rq, Dr(打回返工, h<maxHops), Dc(核验通过落锤)}` |
| **`6: Dc`（宣告）** | **`0`** | **`0`** | **`0`** | **`0`** | **`0`** | **`0`** | **`0`** | **`0`** | **全零闭合封存吸收**：本卷永久封存（后续异议或用户重开必须开关联新周期卷，绝不篡改已封存卷） |
| **`7: Ex`（超期）** | `0` | `0` | `0` | `1` | `0` | `0` | `1` | `0` | 永久锁死 `breachedAt` 违约事实；工程上仅允许上级 `down` 切片下达救援 `Dr`（$h_t < H_{\max}$）或 `Dc` 收口 |

（注：`*` 表示受连续提问守卫 $k_t < 2$ 约束；`†` 表示受纵向跳数守卫 $h_t < H_{\max}$ 约束，保证在途瞬态子矩阵谱半径 $\rho(Q) < 1$、零死循环黑洞。）

- **开卷首步（`current === null`）合法集合**：仅允许 `opinion`、`directive`、`pledge`（手动直开沙盒立约，必带死线）、`request`（代理直接上报超权请示）。
- **`advanceStalker(current, input)` 纯函数 `O(1)` 判定顺序**：
  1. 查 `current === null` 首步白名单或 `STALKER_TRANSITION_MATRIX[rowIdx][colIdx] === 1`（为 `0` 返回 `{ ok: false, code: current.state === "declare" ? "stalker_already_terminal" : "stalker_illegal_transition", expectedNext }`）；
  2. 查方向与权限切片（如 `to === "declare"` 必须 `direction === "down" || gateVerified === true`；`to === "expired"` 必须 `direction === "clock" && deadlineAt !== null && nowMs >= Date.parse(deadlineAt)`；不符回 `stalker_unauthorized_direction`）；
  3. 查数值守卫：`to === "query"` 核验 `queryStreak < 2`（超限回 `stalker_query_limit_exceeded` 提示升格 `request`）；`Rq→Rq`、`Dr→Dr`、`Pl→Dr`、`Rp→Dr`、`Ex→Dr` 核验 `hopCount < maxHops`（超限回 `stalker_hop_limit_exceeded`）；`to === "pledge"` 核验 `deadlineAt` 非空且晚于 `occurredAt`（缺失回 `stalker_pledge_requires_deadline`）；
  4. 计算新五元组 $S_{t+1}$ 与 `expectedNext`（动态剔除当前已达 $k_{t+1} \ge 2$ 时的 `query` 及已达 $h_{t+1} \ge H_{\max}$ 时的跳数边，使返回的 `expectedNext` 100% 精确等于下一步真正可走的合法动作集！）。

### 1.4 6 键回执融合、无改码轻案过闸与通用两步收口引理（`packages/stalker/src/receipt.ts`）

严格遵守 8×8 矩阵中 `A[Pl,Dc] = 0` 与 `A[Qu,Dc] = 0` 的零元约束：

1. **6 键回执映射纯函数 `deriveStepsFromReceipt({ currentState, receipt, hasCodeSandbox, projectId, occurredAt })`**：
   - `receipt.status === "blocked"`：`receipt.asks.length > 0` 产出单步 `[{ to: "request", direction: "up" }]`（球切 `project_admin`）；无多选 `asks` 产出单步 `[{ to: "query", direction: "up" }]`（球切 `project_admin`，受 $k_t < 2$ 约束，若 $k_t = 2$ 自动升格为 `request`）。
   - `receipt.status === "failed"`：产出单步 `[{ to: "report", direction: "up", reportOutcome: "failed" }]`（状态 `blocked`，球切 `project_admin` 待下达重试 `Dr` 或废弃收口）。
   - `receipt.status === "done"`：
     - 若 `hasCodeSandbox === true`（改码沙盒）：产出单步 `[{ to: "report", direction: "up", reportOutcome: "done" }]`（状态 `open`，球切 `project_admin` 等待预览合入，绝不自判 `Dc`）；
     - 若 `hasCodeSandbox === false`（无改码纯诊断会话）：**按矩阵法定路径产出两步原子序列 `[ { to: "report", direction: "up" }, { to: "declare", direction: "down", gateVerified: true, resolution: "completed" } ]`**——严守 `A[Pl,Dc]=0` 留下完整 `Pl → Rp → Dc` 证据轨迹后自动落锤完结。
2. **通用两步过闸收口纯函数 `deriveClosureSteps(currentState, resolution)`（覆盖全部 7 个非 `Dc` 在途态）**：
   - 核查 `STALKER_TRANSITION_MATRIX` 第 6 列（`Dc`）：`Op(0)`、`Rq(2)`、`Dr(3)`、`Rp(5)`、`Ex(7)` 五态均满足 **`A[x_t, Dc] = 1`**，直接产出单步 `[{ to: "declare", direction: "down", gateVerified: true, resolution }]`；
   - 唯二满足 **`A[x_t, Dc] = 0`** 的在途态为 **`Qu(1)` 与 `Pl(4)`**，而二者均满足 **`A[Qu, Rp] = 1`、`A[Pl, Rp] = 1` 且 `A[Rp, Dc] = 1`**！因此当任意权威强制收口或外部机械核验闸（如任务取消、沙盒废弃、沙盒直接合入、七步发版成功、Kuma 探测恢复绿灯、意见在追问期被直接驳回/办结）在 `Qu` 或 `Pl` 态抵达时，`deriveClosureSteps` **统一自动产出两步法定序列 `[{ to: "report", direction: "peer" }, { to: "declare", direction: "down", gateVerified: true, resolution }]`**（先补记一步触发收口的客观事实汇报，再同事务过闸封存 `Dc`），从代数上彻底消灭矩阵拦截死角！

### 1.5 吸收马尔可夫可预测性纯函数 `computeMarkovAbsorptionMetrics`（`packages/stalker/src/markov.ts`）

利用首次到达吸收边界理论（将 6 个在途态 `[Op, Qu, Rq, Dr, Pl, Rp]` 作为瞬态集 $T$，将 `Dc` 正常办结封存与 `Ex` 首次超期违约作为 2 个吸收边界 $A_{\text{abs}}$，忽略进入 `Ex` 之后的人工救援后验边以准确度量首次违约率）：

$$P = \begin{bmatrix} Q_{6\times 6} & R_{6\times 2} \\ \mathbf{0}_{2\times 6} & I_{2\times 2} \end{bmatrix}, \quad N = (I_6 - Q)^{-1}, \quad \mathbf{t} = N \mathbf{1}_6, \quad B = N R$$

- **零外部依赖实现（约 55 行纯 TypeScript）**：
  1. 统计 `transitions: ReadonlyArray<{ from: StalkerMatrixState; to: StalkerMatrixState; count?: number }>` 在 $i \in \{0..5\}, j \in \{0..7\}$ 上的频次矩阵 $C_{6\times 8}$；若总有效样本 `sampleSize === 0`，安全返回 `{ computable: false, reason: "empty_samples", sampleSize: 0, expectedStepsByState: null, absorptionByState: null }`。
  2. 对每行 $i \in \{0..5\}$：若行和 $n_i > 0$，归一化 $Q_{i,j} = C_{i,j}/n_i\;(j<6)$、$R_{i,a} = C_{i,6+a}/n_i\;(a \in \{0,1\})$；若某瞬态尚未观测到样本（$n_i = 0$），置该行 $Q_{i,*} = 0, R_{i,*} = 0$（使 $(I_6 - Q)_{i,i} = 1$ 不破坏可逆性，并在输出中标记 `observedSamples: 0`）。
  3. 对增广矩阵 $[I_6 - Q \mid I_6] \in \mathbb{R}^{6\times 12}$ 执行**带列主元（partial pivoting）的 6×6 高斯-约旦消元**：若任一列最大主元 $|\text{pivot}| < 10^{-9}$（样本仅含未闭合纯内环导致 $I_6 - Q$ 奇异），安全回退 `{ computable: false, reason: "singular_matrix", sampleSize, ... }`，绝不抛出 `NaN` / `Infinity`。
  4. 消元成功返回 `{ computable: true, sampleSize, fundamentalMatrix: N, expectedStepsByState, absorptionByState }`（其中 `expectedStepsByState[state]` 为从该态出发至结案/违约的期望剩余步数 $t_i = \sum_{j=0}^5 N_{i,j}$；`absorptionByState[state]` 为 `{ declareProbability: B[i][0], expiredProbability: B[i][1], observedSamples: n_i }`）。

---

## 2. 数据库迁移 `0033_stalker_and_literature.sql`（`T-0120`）

接续主干 `ed6ef16` 已落地的 `0031_two_tier_admin.sql` 与 `0032_cross_face_bridge.sql`，`T-0120` 生成迁移 **`apps/api/drizzle/0033_stalker_and_literature.sql`**（`_journal.json` `idx: 33`）。两模块各自拥有独立游标表与业务表，**零跨模块共享表、零阻塞工程或人员删除的外键约束**：

```sql
-- apps/api/drizzle/0033_stalker_and_literature.sql

-- ==================== modules/stalker ====================
CREATE TABLE "stalker_cursors" (
  "consumer" text PRIMARY KEY NOT NULL,
  "last_event_id" bigint NOT NULL DEFAULT 0,
  "updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint

CREATE TABLE "stalker_items" (
  "id" uuid PRIMARY KEY NOT NULL,
  "correlation_key" text NOT NULL UNIQUE,
  "parent_item_id" uuid,
  "source_kind" text NOT NULL,
  "title" text NOT NULL,
  "project_id" uuid,
  "feedback_item_id" uuid,
  "task_id" uuid,
  "sandbox_id" uuid,
  "session_id" uuid,
  "sandbox_task_tag" text,
  "submitter_id" uuid,
  "host_node" text,
  "matrix_state" text NOT NULL,
  "status" text NOT NULL,
  "resolution" text,
  "ball_kind" text NOT NULL,
  "ball_target_id" text,
  "ball_label" text NOT NULL,
  "expected_next" jsonb NOT NULL,
  "query_streak" integer NOT NULL DEFAULT 0,
  "hop_count" integer NOT NULL DEFAULT 0,
  "max_hops" integer NOT NULL DEFAULT 3,
  "deadline_at" timestamp with time zone,
  "breached_at" timestamp with time zone,
  "is_terminal" boolean NOT NULL DEFAULT false,
  "last_event_id" bigint,
  "created_at" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone NOT NULL,
  CONSTRAINT "stalker_items_matrix_state_check"
    CHECK ("stalker_items"."matrix_state" IN ('opinion', 'query', 'request', 'directive', 'pledge', 'report', 'declare', 'expired')),
  CONSTRAINT "stalker_items_status_check"
    CHECK ("stalker_items"."status" IN ('open', 'working', 'blocked', 'completed', 'rejected', 'expired')),
  CONSTRAINT "stalker_items_ball_kind_check"
    CHECK ("stalker_items"."ball_kind" IN ('system_admin', 'project_admin', 'project_queue', 'sandbox_session', 'submitter', 'none')),
  CONSTRAINT "stalker_items_query_streak_check"
    CHECK ("stalker_items"."query_streak" >= 0 AND "stalker_items"."query_streak" <= 2),
  CONSTRAINT "stalker_items_hop_count_check"
    CHECK ("stalker_items"."hop_count" >= 0 AND "stalker_items"."hop_count" <= "stalker_items"."max_hops")
);
--> statement-breakpoint
CREATE INDEX "stalker_items_active_ball_idx"
  ON "stalker_items" USING btree ("is_terminal", "ball_kind", "project_id", "updated_at");
--> statement-breakpoint
CREATE INDEX "stalker_items_overdue_scan_idx"
  ON "stalker_items" USING btree ("is_terminal", "matrix_state", "deadline_at")
  WHERE "is_terminal" = false AND "deadline_at" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "stalker_items_task_id_idx" ON "stalker_items" USING btree ("task_id") WHERE "task_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "stalker_items_sandbox_id_idx" ON "stalker_items" USING btree ("sandbox_id") WHERE "sandbox_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "stalker_items_session_id_idx" ON "stalker_items" USING btree ("session_id") WHERE "session_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "stalker_items_sandbox_tag_idx"
  ON "stalker_items" USING btree ("project_id", "sandbox_task_tag")
  WHERE "sandbox_task_tag" IS NOT NULL AND "is_terminal" = false;
--> statement-breakpoint

CREATE TABLE "stalker_steps" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "item_id" uuid NOT NULL REFERENCES "public"."stalker_items"("id") ON DELETE cascade,
  "project_id" uuid,
  "event_id" bigint,
  "idempotency_key" text NOT NULL UNIQUE,
  "from_state" text,
  "to_state" text NOT NULL,
  "direction" text NOT NULL,
  "from_status" text,
  "to_status" text NOT NULL,
  "ball_kind" text NOT NULL,
  "ball_label" text NOT NULL,
  "query_streak" integer NOT NULL,
  "hop_count" integer NOT NULL,
  "summary" text NOT NULL,
  "actor_id" uuid,
  "occurred_at" timestamp with time zone NOT NULL,
  CONSTRAINT "stalker_steps_direction_check"
    CHECK ("stalker_steps"."direction" IN ('up', 'peer', 'down', 'clock'))
);
--> statement-breakpoint
CREATE INDEX "stalker_steps_item_seq_idx" ON "stalker_steps" USING btree ("item_id", "id");
--> statement-breakpoint
CREATE INDEX "stalker_steps_markov_idx"
  ON "stalker_steps" USING btree ("project_id", "from_state", "to_state")
  WHERE "from_state" IS NOT NULL;
--> statement-breakpoint

-- ==================== modules/literature ====================
CREATE TABLE "literature_cursors" (
  "consumer" text PRIMARY KEY NOT NULL,
  "last_event_id" bigint NOT NULL DEFAULT 0,
  "updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint

CREATE TABLE "literature_source_tokens" (
  "id" uuid PRIMARY KEY NOT NULL,
  "source" text NOT NULL,
  "name" text NOT NULL,
  "default_project_id" uuid,
  "token_hash" text NOT NULL UNIQUE,
  "token_prefix" text NOT NULL,
  "rate_limit_per_minute" integer,
  "daily_limit" integer,
  "minute_window" text NOT NULL DEFAULT '',
  "minute_count" integer NOT NULL DEFAULT 0,
  "daily_window" text NOT NULL DEFAULT '',
  "daily_count" integer NOT NULL DEFAULT 0,
  "last_used_at" timestamp with time zone,
  "created_by_id" uuid,
  "created_at" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone NOT NULL,
  CONSTRAINT "literature_tokens_rate_minute_check"
    CHECK ("rate_limit_per_minute" IS NULL OR ("rate_limit_per_minute" >= 1 AND "rate_limit_per_minute" <= 1000)),
  CONSTRAINT "literature_tokens_daily_limit_check"
    CHECK ("daily_limit" IS NULL OR ("daily_limit" >= 1 AND "daily_limit" <= 50000)),
  CONSTRAINT "literature_tokens_minute_count_check" CHECK ("minute_count" >= 0),
  CONSTRAINT "literature_tokens_daily_count_check" CHECK ("daily_count" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "literature_tokens_source_name_lower_idx"
  ON "literature_source_tokens" USING btree ("source", lower("name"));
--> statement-breakpoint

CREATE TABLE "literature_cases" (
  "id" uuid PRIMARY KEY NOT NULL,
  "case_key" text NOT NULL UNIQUE,
  "title" text NOT NULL,
  "project_id" uuid,
  "host_node" text,
  "primary_source" text NOT NULL,
  "latest_kind" text NOT NULL,
  "severity" text NOT NULL DEFAULT 'info',
  "entry_count" integer NOT NULL DEFAULT 0,
  "feedback_item_id" uuid,
  "task_id" uuid,
  "sandbox_id" uuid,
  "session_id" uuid,
  "approval_id" uuid,
  "trace_id" text,
  "feedback_verdict" text,
  "feedback_note" text,
  "feedback_by_id" uuid,
  "feedback_at" timestamp with time zone,
  "opened_at" timestamp with time zone NOT NULL,
  "last_activity_at" timestamp with time zone NOT NULL,
  CONSTRAINT "literature_cases_severity_check"
    CHECK ("literature_cases"."severity" IN ('info', 'warn', 'critical')),
  CONSTRAINT "literature_cases_verdict_check"
    CHECK ("literature_cases"."feedback_verdict" IS NULL OR "literature_cases"."feedback_verdict" IN ('valid', 'false_positive'))
);
--> statement-breakpoint
CREATE INDEX "literature_cases_project_activity_idx"
  ON "literature_cases" USING btree ("project_id", "last_activity_at" DESC);
--> statement-breakpoint
CREATE INDEX "literature_cases_verdict_activity_idx"
  ON "literature_cases" USING btree ("feedback_verdict", "last_activity_at" DESC);
--> statement-breakpoint
CREATE INDEX "literature_cases_task_idx" ON "literature_cases" USING btree ("task_id") WHERE "task_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "literature_cases_sandbox_idx" ON "literature_cases" USING btree ("sandbox_id") WHERE "sandbox_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "literature_cases_session_idx" ON "literature_cases" USING btree ("session_id") WHERE "session_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "literature_cases_trace_idx" ON "literature_cases" USING btree ("trace_id") WHERE "trace_id" IS NOT NULL;
--> statement-breakpoint

CREATE TABLE "literature_entries" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "case_id" uuid NOT NULL REFERENCES "public"."literature_cases"("id") ON DELETE restrict,
  "event_id" bigint UNIQUE,
  "source" text NOT NULL,
  "external_id" text,
  "event_type" text NOT NULL,
  "causal_layer" text NOT NULL,
  "severity" text NOT NULL DEFAULT 'info',
  "project_id" uuid,
  "host_node" text,
  "actor_id" uuid,
  "trace_id" text,
  "title" text NOT NULL,
  "summary" text NOT NULL DEFAULT '',
  "attributes" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "redacted" boolean NOT NULL DEFAULT false,
  "occurred_at" timestamp with time zone NOT NULL,
  CONSTRAINT "literature_entries_layer_check"
    CHECK ("literature_entries"."causal_layer" IN ('L1_signal', 'L2_judgment', 'L3_decision', 'L4_outcome'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "literature_entries_source_external_unique"
  ON "literature_entries" USING btree ("source", "external_id")
  WHERE "external_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "literature_entries_case_seq_idx"
  ON "literature_entries" USING btree ("case_id", "id" ASC);
--> statement-breakpoint
CREATE INDEX "literature_entries_search_time_idx"
  ON "literature_entries" USING btree ("occurred_at" DESC, "source", "event_type");
--> statement-breakpoint

CREATE TABLE "literature_case_feedbacks" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "case_id" uuid NOT NULL REFERENCES "public"."literature_cases"("id") ON DELETE cascade,
  "verdict" text NOT NULL,
  "note" text NOT NULL DEFAULT '',
  "actor_id" uuid NOT NULL,
  "created_at" timestamp with time zone NOT NULL,
  CONSTRAINT "literature_case_feedbacks_verdict_check"
    CHECK ("literature_case_feedbacks"."verdict" IN ('valid', 'false_positive'))
);
--> statement-breakpoint
CREATE INDEX "literature_case_feedbacks_case_idx"
  ON "literature_case_feedbacks" USING btree ("case_id", "id" DESC);
```

---

## 3. 第二层：`modules/stalker`（`@nexus/stalker-module` · 平台球权计分牌与死线吹哨人）

### 3.1 模块自治边界与防同名冲突约定

1. **Workspace 包名约定**：由于 `packages/stalker` 已占用 `"@nexus/stalker"`，`modules/stalker/package.json` 的 `"name"` 必须写为 **`"@nexus/stalker-module"`**（`apps/api/package.json` 依赖 `"@nexus/stalker-module": "workspace:*"`），而契约源名称 `stalkerContract.name` 与 `EventLog` 事件 `source` 保持 `"stalker"`。
2. **「绝不当派单邮差」铁律**：
   - `modules/stalker` **严禁** import 或经依赖回调调用 `modules/sessions`、`modules/queue`、`modules/deploy`、`modules/face-bridge`、`modules/feedback`、`modules/cybernetics`。
   - 组合根 `apps/api/src/stalker-module.ts` 仅向 `createStalkerModule` 注入 `db`、`eventLog`、`timers`、`log`、`now` 以及三个纯只读闭包：`canEditProject`（接 `projects.service.canEdit`）、`listEditableProjectIds`（接 `projects.service.listEditable`）与可选 `findReceiptBySeq`（纯只读提取脱敏 `report` 摘要）。
3. **正式退役旧版公文信与重复回执入口**：
   - 绝不挂载 `POST /api/letters` 与 `POST /api/receipt`（契约单测与集成测试显式断言这两条路径回 `404 not_found`）；代理回执唯一入口为既有 `POST /api/v1/receipts`。

### 3.2 `EventLog` 游标事件到 `@nexus/stalker` 8×8 矩阵步进的确定性归并表

`modules/stalker` 基于 [`ADR 0008`](../../adr/0008-事件日志游标与唤醒.md) 启动单飞消费循环（`eventLog.subscribe` + `@nexus/timers` 缺省 `2_000 ms` 兜底轮询，按 `stalker_steps.idempotency_key = "ev:" + event.id` 幂等），将「意见 → 队列 → 沙盒 → 会话 → 6 键回执 → 合入/发版/恢复」收敛到**同一条 `stalker_items` 行**（已处于 `declare` 封存态的意见若被用户留言重开，则新建 `parent_item_id` 关联的新周期行 `"feedback:<itemId>:r<N>"`，严守 `Dc` 行全零不可篡改）：

| `EventLog` 事件 `type` | 关联键归并策略 | 8×8 矩阵目标态 `to_state`、方向切片与球权/死线切换 |
|---|---|---|
| `feedback.item.created` | 新建 `correlation_key = "feedback:" + payload.itemId`（记 `feedback_item_id`、`project_id`、`submitter_id = payload.actorId`） | 开卷 `to: "opinion"`（`peer`）→ `status: "open"`，球在 **`system_admin`**，挂分拣死线 `+48h` |
| `feedback.item.questioned` | 按未结 `feedback_item_id` 命中 | `Op → Qu`（`down`，若已达 $k_t=2$ 则矩阵自动引导走 `Dc`/`Dr`）→ `status: "blocked"`，球切 **`submitter`**，死线 `+72h` |
| `feedback.item.replied` | 若原卷未封存按 `feedback_item_id` 命中；若原卷已封存 `declare` 且 `payload.reopened === true`，新建关联子卷 `"feedback:<itemId>:r<N>"`（`parent_item_id = old.id`） | 未封存 `Qu → Op`（`up`，重置 $k=0$）或新子卷开卷 `Op` → `status: "open"`，球回 **`system_admin`**，死线 `+48h` |
| `feedback.item.returned` | 关联任务失败/取消导致意见退回待分拣（`modules/feedback/events.ts`）：按 `feedback_item_id = payload.itemId` 查最新卷；若原卷未封存先经 **`deriveClosureSteps(..., "rejected")`** 封存旧尝试，随后新建关联周期子卷 `"feedback:<itemId>:r<N>"`（`parent_item_id = old.id`，`task_id = null`） | 新周期子卷开卷 `to: "opinion"`（`peer`）→ `status: "open"`，球回 **`system_admin`**（`"关联施工任务未完成已退回，等待系统管理员重新分拣"`），挂死线 `+48h`（严守已封存 `Dc` 行全零不可篡改） |
| `feedback.item.accepted` | 按未结 `feedback_item_id` 命中，**原地绑定 `task_id = payload.taskId`** | `Op → Dr`（`down`）→ `status: "open"`，球切 **`project_queue`**，死线 `+30m` |
| `feedback.item.rejected` / `feedback.item.completed` | 按未结 `feedback_item_id` 命中 | 统一调 **`deriveClosureSteps(currentState, "rejected" \| "completed")`**（`Op/Rq/Dr/Rp/Ex` 直走 `→ Dc`；若当前处于 `Qu` 或 `Pl`，自动两步 `x_t → Rp(peer) → Dc(down)`）→ 球停 **`none`**，清死线，`is_terminal = true` |
| `queue.task.enqueued` | 先按 `task_id` 查；再按 `dedupeKey`（`"feedback:<id>"` 或 `"cyber-kuma:<projectId>:..."`）查未结项；否则新建 `"task:" + taskId`。**写入 `sandbox_task_tag = "task-" + taskId.replaceAll("-", "").slice(0, 12) + "-" + attempt`** | 若已在 `directive`（刚由 `feedback.item.accepted` 推进）且 `attempt === 1` 仅补齐 `sandbox_task_tag`；若前态为 `report`/`expired`（人工点 `retry` 重试）则走 `Rp/Ex → Dr`（`down`，$h+1$）；若前态为 `opinion`（如 `kuma.service.down` 开卷后芯核自动入队）则走 `Op → Dr`（`down`）；否则开卷 `to: "directive"`（`down`），球在 **`project_queue`**，死线 `+30m` |
| `sessions.session.created`（`kind === "sandbox"`） | 主干 `sandboxes.ts:146-175` 在建沙盒事务内**先发 `session.created`（含 `sessionId, name`，无 `sandboxId`）、后发 `sandbox.created`（含 `sandboxId, task`，无 `sessionId`）**：① 先按 `(project_id = payload.projectId, sandbox_task_tag = payload.name)` 匹配未结队列项，命中则原地绑定 `session_id = payload.sessionId`（零新建重复行）；② 未命中（手动直开沙盒）则新建 `correlation_key = "sandbox-session:" + payload.sessionId`（记 `session_id = payload.sessionId`、`sandbox_task_tag = payload.name`） | 手动直开沙盒开卷记 `to: "directive"`（`down`）；已匹配队列项仅原地补填 `session_id` |
| `sessions.sandbox.created` | 按 `(project_id = payload.projectId, sandbox_task_tag = payload.task)` 匹配未结项（确定性命中上一步队列项或刚由 `session.created` 开卷的手动沙盒项），**原地补填 `sandbox_id = payload.sandboxId`**；极端无前置会话场景兜底建 `"sandbox:" + payload.sandboxId` | 仅原地绑定 `sandbox_id`（零重复行、零 `undefined` 键） |
| `sessions.session.started`（`kind === "sandbox"`）/ `queue.task.dispatched` / `queue.task.resumed` | 按 `session_id`、`sandbox_id` 或 `task_id` 命中未结项 | **严格区分前态走 8×8 矩阵 `1` 边（绝不触碰 `A[Qu,Dr]=0` 与 `A[Rq,Pl]=0`）**：<br>• 前态为 `directive` 或 `opinion`：单步 `Dr/Op → Pl`（`up`），**挂执行死线 `now + 30m`**，球在 **`sandbox_session`**<br>• 前态为 `request`（`Rq`）：法定两步 **`Rq → Dr`（`down`，人拍板下达继续指令，$h$ 不变）紧接 `Dr → Pl`（`up`）**<br>• 前态为 `query`（`Qu`，注意 `A[Qu,Dr]=0` 而 `A[Qu,Op]=1, A[Op,Pl]=1`）：法定两步 **`Qu → Op`（`down`，人答复澄清并重置 $k=0$）紧接 `Op → Pl`（`up`）**<br>• 前态为 `report` 或 `expired`：法定两步 **`Rp/Ex → Dr`（`down`，$h+1$）紧接 `Dr → Pl`（`up`）**<br>• 当前已在 `pledge`：严守 `A[Pl,Pl]=0`，幂等不重刷死线 |
| `sessions.receipt.recorded` | 按 `sandbox_id`（优先）或 `session_id` 命中未结项 | 调 `deriveStepsFromReceipt`：<br>• `blocked` + `asksCount > 0`（含控制芯核 Kuma 排障沙盒提交候选修复后请求人工预览合入发版的回执）→ `Pl → Rq`（`up`，`status: "blocked"`，球切 **`project_admin`**，死线 `+24h`）<br>• `blocked` + `asksCount === 0` → `Pl → Qu`（`up`，`status: "blocked"`，球切 **`project_admin`**，死线 `+24h`）<br>• `done` + `sandboxId !== null`（手动直开改码沙盒）→ `Pl → Rp`（`up`，`status: "open"`，球切 **`project_admin`** `"完工待预览合入"`，死线 `+24h`）<br>• `done` + `sandboxId === null`（无改码诊断任务）→ **两步过闸 `Pl → Rp`（`up`）+ `Rp → Dc`（`down`, `gateVerified: true`, `completed`）** 直结<br>• `failed` → `Pl → Rp`（`up`，`status: "blocked"`，球切 **`project_admin`** `"执行失败待重试或废弃"`，死线 `+24h`） |
| `queue.task.waiting`（无回执中断：`stalled`/`exited`/`stopped`/`restart`/`conflict`） | 按 `task_id` / `sandbox_id` 命中尚处 `pledge` 的未结项 | `Pl → Qu`（`up`，若 $k_t=2$ 自动升格 `Pl → Rq`）→ `status: "blocked"`，球切 **`project_admin`**，死线 `+24h` |
| `queue.task.canceled` / `sessions.sandbox.discarded` | 按 `task_id` / `sandbox_id` 命中未结项 | 统一调 **`deriveClosureSteps(currentState, "rejected")`**（在 `Qu`/`Pl` 态自动走 `x_t → Rp → Dc`，其余态直走 `→ Dc`），球停 `none`，清死线，`is_terminal = true` |
| `sessions.sandbox.merged` | 按 `sandbox_id` 命中未结项 | • 若 `source_kind === "kuma_outage"`（生产掉线排障沙盒经工程管理员两步确认合入后，仍需工程管理员手动触发七步发布上线）：若当前在 `Rq`/`Dr` 先经 `Rq → Dr → Pl → Rp`（或若在 `Pl`/`Qu` 走 `x_t → Rp`）停在 **`report` / `open`**，球留 **`project_admin`**（`"候选修复已合入，等待工程管理员七步发布上线"`）<br>• 普通研发任务：统一调 **`deriveClosureSteps(currentState, "completed")`** 落锤 `Dc`，球停 `none`，清死线 |
| `deploy.release.succeeded` | 命中同 `project_id` 未结 `kuma_outage` 项 | 统一调 **`deriveClosureSteps(currentState, "completed")`**（在 `Qu`/`Pl` 自动补 `→ Rp` 后过闸 `Rp → Dc`），球停 `none`，清死线 |
| `literature.telemetry.ingested` | • `kuma.host.down`：`"kuma:host:" + hostNode`<br>• `kuma.service.down`：`"kuma:service:" + hostNode + ":" + projectSlug`<br>• `*.recovered`：按同 `correlation_key`（及同工程未结 `kuma_outage`）命中未结项 | • `kuma.host.down` → 开卷 `Op`（`peer`，球在 **`system_admin`**，死线 `+15m`）<br>• `kuma.service.down` → 开卷 `Op`（`peer`，球在 **`project_admin`**，死线 `+30m`；随后芯核自动入队触发 `Op → Dr`）<br>• `*.recovered` → **统一调 `deriveClosureSteps(currentState, "completed")`**（哪怕恢复时沙盒仍处 `Pl` 执行中或 `Qu` 提问中，均先合法补记 `Pl/Qu → Rp` 再过闸 `Rp → Dc` 结案，零矩阵冲突！） |

### 3.3 `@nexus/timers` 死线违约扫描器与 `modules/stalker` 事件

1. **时钟算子扫描循环（`overdue-scanner.ts`）**：
   - 每 `15_000 ms`（`tuning.overdueScanMs` 可拨表）扫描 `is_terminal = false AND matrix_state <> 'expired' AND deadline_at IS NOT NULL AND deadline_at <= $now`。
   - 逐条在单事务内经 `advanceStalker(current, { to: "expired", direction: "clock", occurredAt: nowIso })` 校验通过后执行原子 CAS 更新（置 `matrix_state = 'expired'`、`status = 'expired'`、`breached_at = COALESCE(breached_at, $now)`），写入 `stalker_steps(direction = 'clock')` 并**同事务发射 `stalker.item.overdue`**，提交后调 `eventLog.notify()`。
2. **发出的事件（`source = "stalker"`，`events.ts` 严格 `z.strictObject`；游标自跳过 `event.source === "stalker"`）**：
   - `stalker.item.stepped`：`{ itemId, correlationKey, projectId, fromState, toState, direction, status, ballKind, queryStreak, hopCount, deadlineAt, isTerminal, triggerEventId }`
   - `stalker.item.overdue`：`{ itemId, correlationKey, projectId, fromState, ballKind, deadlineAt, breachedAt, overdueMs }`

### 3.4 `modules/stalker` HTTP 契约总表（`all`/`dev` 挂载，`prod` 回 `404`）

> **静态路径注册顺序铁律**：`my-ball`、`overdue`、`metrics`、`items`、`steps` **必须在 `routes.ts` 与 `bindings` 中排在 `GET /api/v1/stalker/items/{itemId}` 之前**。

| `operationId` | 方法与路径 | 访问级别 | 可见性过滤与请求 / 响应契约 |
|---|---|---|---|
| `listMyBallStalkerItems` | `GET /api/v1/stalker/my-ball` | `user` | 查询参数：`{ projectId?: uuid, includeExpired?: boolean (缺省 true), limit?: 1..100 }`。<br>过滤语义（零越权）：<br>• 系统管理员（`caller.isAdmin`）：返回未封存且 `ballKind === "system_admin"`（或本人 `submitter_id === caller.id`，或 `status === "expired"` 全局违约吹哨项）的在途项；<br>• 工程管理员 / 协作者：调用 `listEditableProjectIds(caller)`，返回所辖可编辑工程下 `ballKind === "project_admin"`（或本工程 `status === "expired"`）的未封存项，外加本人 `submitter_id === caller.id && ballKind === "submitter"` 的待答复项。<br>`200`: `{ items: StalkerItemView[], counts: { myBall: number, overdue: number } }` |
| `listStalkerItems` | `GET /api/v1/stalker/items` | `user` | 工程在途与近期追溯列表：`{ projectId?: uuid, status?: StalkerStatus, activeOnly?: boolean (缺省 true), limit?: 1..100 }`（无编辑权指定 `projectId` 回 `404`）。<br>`200`: `{ items: StalkerItemView[] }` |
| `listOverdueStalkerItems` | `GET /api/v1/stalker/overdue` | `user` | 超期悬空榜（`matrix_state = 'expired' AND is_terminal = false`，按 `breached_at ASC` 排序，按两级管理员可见性过滤）。<br>`200`: `{ items: StalkerItemView[] }` |
| `getStalkerMarkovMetrics` | `GET /api/v1/stalker/metrics` | `user` | 按可见范围（可选 `?projectId=<uuid>`）聚合 `stalker_steps` 的 `(from_state, to_state)` 观测频次，调用 `@nexus/stalker` 的 `computeMarkovAbsorptionMetrics` 返回 8×8 实证转移统计、期望剩余结案步数与各态办结/违约吸收概率。<br>`200`: `{ metrics: StalkerMarkovMetricsView }` |
| `getStalkerItem` | `GET /api/v1/stalker/items/{itemId}` | `user` | 返回单条五元组状态详情及完整 `steps: StalkerStepView[]`；不可见或不存在回 `404`。<br>`200`: `{ item: StalkerItemView, steps: StalkerStepView[] }` |
| `recordStalkerStep` | `POST /api/v1/stalker/steps` | `user` | 显式扩展步进登记口：`{ correlationKey, title?, projectId?, toState: StalkerMatrixState, direction: "up"\|"peer"\|"down", summary, ballWith?, deadlineAt?, resolution?, idempotencyKey }`。<br>门禁：`direction === "down"` 且 `toState === "declare"` 仅允许系统管理员或该工程管理员（普通 `'editor'` 回 `403 stalker_forbidden`）；违反 8×8 矩阵或 $k<2$ / $h<H_{\max}$ 守卫回 **`409`**（返回退件原因码与精确 `expectedNext` 供调用方自纠）。<br>`201` / `200`: `{ item: StalkerItemView, deduplicated: boolean }` |

---

## 4. 第三层：`modules/literature`（`@nexus/literature` · 纯粹历史档案馆与 `R223` 入口）

### 4.1 `R223` 外部机器事件入库协议与 Bearer 令牌守卫

1. **按源签发 `nx_lit_` 256 位随机 Bearer 令牌（零静态 HMAC 三段票兼容）**：
   - 令牌格式：`nx_lit_` + `randomBytes(32).toString("base64url")`，数据库 `literature_source_tokens` **仅存 64 位小写 SHA-256 散列 `token_hash` 与前 14 位 `token_prefix`**，明文 `secret` 仅在签发（`201`）与轮换（`200`）时返回一次。
   - 每枚令牌绑定受控事件源 `source`（`/^[a-z][a-z0-9-]{1,47}$/`，如 `kuma-bridge`），请求体若显式携带 `source` 且与令牌 `source` 不符，回 `403 literature_source_mismatch`。
2. **中间件挂载精确位置（`apps/api/src/app.ts`）**：
   - 标准路由 `POST /api/v1/literature/ingest`（`ingestLiteratureEvent`）与兼容路由 **`POST /api/event`**（`ingestExternalEventCompat`）声明为 `route("public", ...)`（不污染顶层 `securitySchemes` 单 `cookieSession` 锁）。
   - 在 `apps/api/src/app.ts` 的 `guardedPaths` 加入 **`"/api/event"`**，并将 `literatureIngestGuard` 严格夹在 `accessGuard` 与 `jsonBodyGuard` 之间：先验可见 ASCII Bearer + SHA-256 `timingSafeEqual`（失败 **零读体回 `401 literature_token_invalid`**），再经 `hono/body-limit` 限体 `256 KiB`（超限回 `413 literature_payload_too_large`），随后在用例层执行单行 `SELECT ... FOR UPDATE` 分钟/日两级配额核验（超限回 `429 literature_rate_limited` 带 `Retry-After`）。
3. **UTF-8 中文零损、9 类凭据脱敏与 `(source, externalId)` 幂等**：
   - 对 `title`、`summary` 及 `attributes` 字符串值完整保留 UTF-8 中文，逐项过 `deps.inspect(text, "in", resolvedProjectId)`：命中 `blocked` 退还当日配额并回 `422 literature_text_blocked`；命中 `redacted` 仅落库 `[REDACTED:<type>]` 脱敏文本。
   - 命中 `(source, external_id)` 部分唯一索引时退还当日配额、回 `200 { entryId, caseId, caseKey, deduplicated: true }` 且不重发事件；首次写入在单事务内归卷、追加 `literature_entries`（`L1_signal`）并发射 `literature.telemetry.ingested`，提交后调 `eventLog.notify()`。

### 4.2 全站 `EventLog` 游标归卷、`/why` L4 因果溯源与人工现实反馈打标

1. **确定性案卷归并（`correlator.ts`）**：按 ① 显式业务关联键（`feedback:<id>`、`kuma:host:<node>`、`kuma:service:<node>:<slug>`、`gateway:<node>:<cap>`）→ ② 实体因果链反查（`approvalId` / `sandboxId` / `taskId` / `sessionId` / `feedbackItemId`）→ ③ 同链路 `traceId` → ④ 独立治理事件确定性键归入 `literature_cases`；`literature_entries` 只追加、永不更新或删除。
2. **`/why` 四层因果溯源（`GET /api/v1/literature/cases/{caseId}/why`）**：
   - `L1_signal`：外部遥测、新意见、网关健康变化、发布探活掉线、安检标记；
   - `L2_judgment`：`cybernetics.evaluation.recorded`（规则 ID + 版本号 + 三道熔断结论）、`stalker.item.overdue`（死线违约吹哨）；
   - `L3_decision`：`stalker.item.stepped`（8×8 矩阵步进轨迹）、`cybernetics.approval.{created,decided}`（真实批准人 `actorId`）、意见分拣、沙盒合入/废弃、权限变更；
   - `L4_outcome`：队列派发与完结、6 键回执落库、七步发布结果、网关路由生效、`literature.case.tagged` 人工评价。
3. **人工现实反馈打标（`PUT /api/v1/literature/cases/{caseId}/feedback`）**：
   - 支持系统管理员（全站）与本工程管理员（所辖工程）一键标注 `verdict: "valid" | "false_positive"` 及可选脱敏 `note`，追加 `literature_case_feedbacks` 审计行并发 `literature.case.tagged`；**按产品负责人裁决，本期仅做打标留痕与检索筛选，不做「连续 3 次误报自动停用规则」**。

### 4.3 `modules/literature` HTTP 契约总表（`all`/`dev` 挂载，`prod` 回 `404`）

| `operationId` | 方法与路径 | 访问级别 | 权限门禁与核心请求 / 响应契约 |
|---|---|---|---|
| `ingestLiteratureEvent` / `ingestExternalEventCompat` | `POST /api/v1/literature/ingest`、`POST /api/event` | `public`（Bearer 守卫） | `nx_lit_` Bearer 恒时验签 + 256KiB 限体 + 两级限频 + 9 类凭据脱敏 + `(source, externalId)` 幂等。<br>`201` / `200`: `{ entryId: number, caseId: uuid, caseKey: string, deduplicated: boolean, redacted: boolean }` |
| `listLiteratureCases` | `GET /api/v1/literature/cases` | `user` | 多维检索：`{ q?, projectId?, source?, severity?, feedbackVerdict?: "untagged"\|"valid"\|"false_positive", from?, to?, before?, limit? }`（按系统管理员全站 / 工程 `listEditable` 过滤）。<br>`200`: `{ cases: LiteratureCaseSummary[], hasMore: boolean }` |
| `getLiteratureCase` | `GET /api/v1/literature/cases/{caseId}` | `user` | 返回案卷详情、人工打标历史与按 `id ASC` 保序的不可篡改时间线 `entries`；无可见权回 `404` |
| `getLiteratureCaseWhy` | `GET /api/v1/literature/cases/{caseId}/why` | `user` | 返回 `{ caseId, caseKey, layers: { signal, judgment, decision, outcome }, feedbackVerdict }` |
| `tagLiteratureCaseFeedback` | `PUT /api/v1/literature/cases/{caseId}/feedback` | `user` | 系统管理员或本工程管理员可写（不可见 `404`，普通 `'editor'` `403 literature_forbidden`） |
| `listLiteratureTokens` / `createLiteratureToken` / `updateLiteratureToken` / `rotateLiteratureToken` / `revokeLiteratureToken` | `GET/POST /api/v1/literature/tokens`、`PATCH/POST rotate/DELETE /api/v1/literature/tokens/{tokenId}` | `admin` | 系统管理员按源签发、限频配置、轮换与吊销 `nx_lit_` 256 位 Bearer 令牌 |

---

## 5. 文件拆分预算与验证清单（`T-0119` 协议核 + `T-0120`）

| 归属任务卡 | 文件路径 | 预算行数 | 职责说明 |
|---|---|---|---|
| `T-0119` | `packages/stalker/{package.json,tsconfig.json,src/index.ts,src/types.ts}` | 各 ≤ 170 行 | `@nexus/stalker` 包声明、八态基、三维方向切片、五元组 $S_t$ 与 6 键回执 Zod Schema |
| `T-0119` | `packages/stalker/src/{matrix.ts,receipt.ts,markov.ts}` | ≤ 230 / ≤ 160 / ≤ 120 行 | 8×8 布尔转移矩阵与 `advanceStalker` 守卫引擎、6 键回执/遥测投射、6×6 高斯消元吸收马尔可夫 `computeMarkovAbsorptionMetrics` |
| `T-0119` | `packages/stalker/src/stalker.test.ts` | ≤ 340 行 | 64 格 8×8 矩阵穷举断言（含 `Op→Op`、`Pl→Dc`、`Pl→Pl`、`Rq→Pl`、`Dc→*` 全零红线）、$k<2$ 与 $h<H_{\max}$ 守卫、方向切片拦截、马尔可夫解析解/空样本/奇异矩阵回退单测 |
| `T-0120` | `modules/stalker/{module.md,package.json,index.ts,schema.ts,repo.ts}` | 各 ≤ 290 行 | `@nexus/stalker-module` 三表定义、步进与马尔可夫转移频次聚合 SQL |
| `T-0120` | `modules/stalker/{routes.ts,schemas.ts,codes.ts,events.ts,projector.ts,consumer.ts,overdue-scanner.ts,service.ts}` | 各 ≤ 240 行 | 6 条路由（静态路径先于 `{itemId}`）、`EventLog` 到 8×8 矩阵归并投射、死线 CAS 吹哨与门面（`service.ts ≤ 220` 行） |
| `T-0120` | `modules/literature/{module.md,package.json,index.ts,schema.ts,repo.ts,repo-tokens.ts}` | 各 ≤ 290 行 | 文献馆五表定义、案卷全文/多维检索 SQL 与 `FOR UPDATE` 令牌限频 SQL |
| `T-0120` | `modules/literature/{routes.ts,routes-ingest.ts,schemas.ts,codes.ts,events.ts,tokens.ts,ingest.ts,correlator.ts,why.ts,service.ts}` | 各 ≤ 230 行 | `R223` Bearer 守卫入库、因果归卷、`/why` 四层组装、打标留痕与薄门面（`service.ts ≤ 230` 行） |
| `T-0120` | `apps/api/src/{stalker-module.ts,literature-module.ts,hall-module.ts}` + `app.ts`/`compose*.ts`/`contract-sources.ts` | 新增各 ≤ 120 行 | 无环组合根接线、`/api/event` 守卫挂载、`prod` 面屏蔽与契约生成 |
