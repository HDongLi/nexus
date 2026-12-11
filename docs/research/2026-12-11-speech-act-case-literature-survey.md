# 言语行为状态机、自适应案例管理与多智能体承诺协议学术文献调研报告

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-11 |
| 用途 | 支撑学术论文 *Related Work* 谱系梳理、国际标准术语零造词定名与增量创新边界界定 |
| 关联代码与规格 | `packages/stalker`（$8 \times 8$ 受守卫言语行为状态转移矩阵与吸收马尔可夫核）、`modules/stalker`（在途球权计分牌与死线巡检）、`modules/literature`（不可篡改案卷文献馆与四层因果溯源）、`modules/cybernetics`（三道熔断去官僚化控制芯核） |
| 文献核验纪律 | 本报告收录的全部 42 项专著、顶会/顶刊论文与 IEEE / OMG / FIPA 国际标准均经一手书目源逐条核实作者、年份、出处、页码及 DOI / ISBN / 标准号 / arXiv 编号 |

---

## 0. 核心研究命题的形式化表述

本文献调研围绕如下核心命题展开学术坐标定位：

> 如何将企业组织中**以人的分工与权责经历为锚点的一整桩有始有终的事务**（如新产品研发、软件系统排障改进、合同客户资料整改），从无限维非结构化业务上下文空间 $\mathcal{E}_{\text{raw}}^*$，通过免手工干预的平台事件**同态投影（Homomorphic Projection）**压缩至 **$8 \times 8$ 受守卫言语行为布尔状态转移矩阵** $A \in \{0,1\}^{8\times 8}$（耦合三维组织权威方向切片 $d \in \{\text{up}, \text{peer}, \text{down}, \text{clock}\}$ 与五元组守卫状态 $S_t = (x_t, b_t, d_t, k_t, h_t)$）上的**有限轨迹（Finite Trace）**，进而诱导统一的**吸收马尔可夫链（Absorbing Markov Chain）** $N = (I_6 - Q)^{-1}$ 度量跨事务期望剩余步数与违约概率，并将封存案卷持久化至不可篡改的**组织情景记忆库（文献馆）**以支撑因果追溯检索？

这一命题横跨**计算机支持的协同工作（CSCW）**、**业务流程管理与流程挖掘（BPM & Process Mining）**、**多智能体系统（MAS）**以及 **2024–2026 大语言模型智能体（LLM Agents）**四大领域。下文系统梳理四大巨人谱系的一手原典、术语规范及本工作的精确创新边界。

---

## 第一部分：四大巨人谱系与一手文献精要

### 1.1 巨人一：语言/行动视角（Language/Action Perspective, LAP）与 1994 Suchman–Winograd 之争

#### （1）语用学哲学底座：Austin 与 Searle 的言外行为五分法
- **一手原典**：J. L. Austin (1962) *How to Do Things with Words* `[R1]`；John R. Searle (1969) *Speech Acts* `[R2]`；**John R. Searle (1976)** *"A Classification of Illocutionary Acts"* (*Language in Society*, 5(1), 1–23, `DOI: 10.1017/S0047404500006837`) `[R3]`。
- **核心贡献**：Searle `[R3]` 基于**言外之点（illocutionary point）**与**话语—世界适配方向（direction of fit）**，将人类一切具有制度效力的言外行为严格收敛为五类完备等价类：
  1. **断言类（Assertives，词配世界）**：说话人对命题真值负责（对应本协议的 `opinion` 意见与 `report` 汇报）；
  2. **指令类（Directives，世界配词）**：说话人试图促使听话人采取行动（按认知缺口与组织职权分化为本协议的 `query` 提问、`request` 越权请示与 `directive` 权威指令）；
  3. **承诺类（Commissives，世界配词）**：说话人为自身绑定未来行动义务（对应本协议强制挂载有限死线的 `pledge` 承诺）；
  4. **宣告类（Declarations，双向同时适配）**：**唯有依托制度性权威（institutional authority）**，话语一经成功发出即刻改变外部制度事实（对应本协议仅对向下权威切片 `down` 或机械核验闸开放的 `declare` 宣告封存）；
  5. **表情类（Expressives，空适配方向）**：纯粹情感表达（不承载制度履约状态转移，故在组织协调自动机中被有意识滤除）。

#### （2）行动会话有限状态机（Conversation for Action, CfA）与 *The Coordinator* 商业实践
- **一手原典**：**Terry Winograd & Fernando Flores (1986; 1987 平装版)** *Understanding Computers and Cognition: A New Foundation for Design*（第 5 章及图 5.1 *"The basic conversation for action"*）`[R4]`；**Terry Winograd (1987–1988)** *"A Language/Action Perspective on the Design of Cooperative Work"* (*Human-Computer Interaction*, 3(1), 3–30) `[R5]`；**Fernando Flores, Michael Graves, Brad Hartfield, & Terry Winograd (1988)** *"Computer Systems and the Design of Organizational Interaction"* (*ACM Transactions on Office Information Systems*, 6(2), 153–172, `DOI: 10.1145/42282.42284`) `[R6]`。
- **核心贡献**：Winograd 与 Flores 拒绝将企业信息系统仅仅视为「数据搬运管道」，提出**组织本质上是承诺与会话的网络（networks of commitments）** `[R4, R6]`。他们在图 5.1 中首次给出双边协作（发起方 $A$ 与执行方 $B$）的 **9 状态有限状态转移网（Conversation for Action, CfA）**：从初始请求（`A: Request`，态 1→2）出发，经承诺（`B: Promise`，态 2→3）、反提议（`Counter-offer`）、完工断言（`B: Assert`，态 3→4），最终抵达成功吸收终态（`A: Declare` 宣告满意，态 4→**态 5**），或经撤回/拒绝/毁约进入异常吸收终态（**态 7、8、9**）`[R4, R5]`。Action Technologies 据此推出了早期著名商用群件 ***The Coordinator*** `[R6]`。

#### （3）著名的「手工打标签用户抵触教训」与 1994 Suchman–Winograd 世纪论战
- **一手原典**：
  - 实证阻力与成本—收益不对称：**Jonathan Grudin (1988)** *"Why CSCW Applications Fail"* (*ACM CSCW '88*, 85–93, `DOI: 10.1145/62266.62273`) `[R7]`；**Christine V. Bullen & John L. Bennett (1990)** *"Learning from User Experience with Groupware"* (*ACM CSCW '90*, 291–302, `DOI: 10.1145/99332.99362`) `[R8]`。
  - 核心交锋：**Lucy Suchman (1994)** *"Do Categories Have Politics? The Language/Action Perspective Reconsidered"* (*Computer Supported Cooperative Work*, 2(3), 177–190, `DOI: 10.1007/BF00749015`) `[R10]`；**Terry Winograd (1994)** *"Categories, Disciplines, and Social Coordination"* (*Computer Supported Cooperative Work*, 2(3), 191–197, `DOI: 10.1007/BF00749016`) `[R11]`。
- **关键历史教训（直接决定本系统的架构取舍）**：
  - *The Coordinator* 在真实企业落地时遭遇了极其普遍的一线抵触与绕过（员工退化为只用纯文本邮件）`[R8]`。Grudin `[R7]` 与 Bullen & Bennett `[R8]` 从人机交互经济学指出其致命伤：**付出额外形式化打标劳动的人（被迫在发每封信前手工选择「这是请求、反提议还是承诺」的一线执行者）与享受追踪透明性收益的人（管理者）严重错位**。
  - Suchman (1994) `[R10]` 更从情境行动论（situated action）发起深刻批判：强迫人类在日常协作中手工为每句话做前置「意图盘查（intention-accounting）」并塞入刚性言语行为菜单，绝非中立的技术工具，而是将情境化的人际协商异化为自上而下的官僚规训与行政负担。
  - Winograd (1994) `[R11]` 在同刊回应中给出同样不可磨灭的洞见：在跨越时空与部门边界的大规模复杂组织中，单靠面对面默会消歧已不可能，显式的承诺结构就如同**复式簿记会计学（organizational accounting）**一样，是使权责可见、防止事务静默沉没的必要基础设施；*The Coordinator* 的挫败在于**让人手工充当形式化编码员的交互方式**，而非承诺状态机本身。

#### （4）ActionWorkflow 四阶段承诺闭环
- **一手原典**：**Raúl Medina-Mora, Terry Winograd, Rodrigo Flores, & Fernando Flores (1992)** *"The ActionWorkflow Approach to Workflow Management Technology"* (*ACM CSCW '92*, 281–288, `DOI: 10.1145/143457.143475`；扩展期刊版载于 *The Information Society*, 1993, 9(4), 391–404) `[R9]`。
- **核心贡献**：将 CfA 提炼为委托方（`Customer`）与执行方（`Performer`）之间的四阶段标准业务闭环：**① Preparation（准备 / `Request`）→ ② Negotiation（协商达约 / `Promise`）→ ③ Performance（履约与完工汇报 / `Report`）→ ④ Acceptance（验收落锤 / `Declaration of Satisfaction`）**，并将复杂企业流程建模为主环嵌套子环的分形承诺网络 `[R9]`。

---

### 1.2 巨人二：流程挖掘、声明式约束与自适应案例管理国际标准（Process Mining, DECLARE & ACM / CMMN）

#### （1）Wil van der Aalst 流程挖掘与 IEEE Std 1849 (XES) 四层权威本体
- **一手原典**：**Wil M. P. van der Aalst (2016)** *Process Mining: Data Science in Action* (2nd ed., Springer, `DOI: 10.1007/978-3-662-49851-4`) `[R16]`；**IEEE Std 1849-2016** *IEEE Standard for eXtensible Event Stream (XES) for Achieving Interoperability in Event Logs and Event Streams* (`DOI: 10.1109/IEEESTD.2016.7740858`；2023 年修订续版为 **IEEE Std 1849-2023**, `DOI: 10.1109/IEEESTD.2023.10267858`) `[R17]`。
- **核心贡献**：IEEE XES 标准与 van der Aalst 为「如何把真实组织运行记录为可挖掘、可追溯的数学对象」确立了全球通用的三层日志容器与四元本体 `[R16, R17]`：
  - **`Log`（事件日志 `<log>`）**：特定业务域内全部历史实例的集合；
  - **`Case`（案例 / 案卷实例）与 `Trace`（轨迹 `<trace>`）**：`Case` 是具有明确起止边界的一桩具体业务事务实例（如一次客户资料整改单、一次故障排障案卷）；`Trace` $\sigma = \langle e_1, e_2, \dots, e_n \rangle$ 是隶属于同一 `Case` 的有限、严格按时间全序排列的事件序列；
  - **`Event`（事件 `<event>`）**：在某一瞬时发生的不可变原子记录（携带时间戳 `time:timestamp`、执行主体 `org:resource` 与载荷属性），每个 `Event` 唯一隶属于一个 `Case`；
  - **`Activity`（活动类别 `concept:name`）**：`Event` 所实例化的规范动作等价类标签（即有限字母表 $\Sigma$ 中的符号）。

#### （2）DECLARE 声明式流程约束：以「反向禁令」替代「写死路径」
- **一手原典**：**Maja Pesic, Helen Schonenberg, & Wil M. P. van der Aalst (2007)** *"DECLARE: Full Support for Loosely-Structured Processes"* (*11th IEEE International Enterprise Distributed Object Computing Conference, EDOC 2007*, 287–298, `DOI: 10.1109/EDOC.2007.4384001`) `[R14]`。
- **核心贡献与同本协议的代数对比**：传统指令式工作流（Petri 网、BPMN）采取**封闭世界假设**（凡未显式连线的路径一律非法），面对知识型事务极易退化为难以维护的「意大利面条图」。Pesic 与 van der Aalst 提出基于有限轨迹线性时序逻辑（$\text{LTL}_f$）的 **DECLARE 声明式范式（开放世界假设）**：**凡未被约束禁止的转移一律合法** `[R14]`。
  - *对比分析*：通用 $\text{LTL}_f$ 约束在运行时需编译为有限自动机乘积，最坏情形面临指数级状态爆炸；而本系统的 $8 \times 8$ 布尔转移矩阵 $A \in \{0,1\}^{8\times 8}$ 将核心组织纪律直接编码为**一阶马尔可夫零元禁令（$A_{i,j} = 0$）**（如 $A[\text{Op},\text{Op}]=0$ 禁平级口水拉扯、$A[\text{Pl},\text{Dc}]=0$ 禁跳过汇报自判完结、$A[\text{Pl},\text{Pl}]=0$ 禁原地自刷死线、$A[\text{Rq},\text{Pl}]=0$ 禁未获指令擅自立约），辅以两个有界标量计数器（连问 $k_t < 2$、纵向跳数 $h_t < H_{\max}$），从而在 **$O(1)$ 查表复杂度**下同时获得 DECLARE 的多分支灵活性与强形式化防漂移保证。

#### （3）Case Handling、自适应案例管理（ACM）与 OMG CMMN 1.1 标准
- **一手原典**：**Wil M. P. van der Aalst, Mathias Weske, & Dolf Grünbauer (2005)** *"Case Handling: A New Paradigm for Business Process Support"* (*Data & Knowledge Engineering*, 53(2), 129–162, `DOI: 10.1016/j.datak.2004.07.003`) `[R13]`；**Keith D. Swenson (Ed., 2010)** *Mastering the Unpredictable: How Adaptive Case Management Will Revolutionize the Way That Knowledge Workers Get Things Done* (Meghan-Kiffer Press, `ISBN: 978-0-929652-12-2`) `[R15]`；**OMG CMMN 1.1 (2016)** *Case Management Model and Notation*, Version 1.1 (`formal/2016-12-01`) `[R18]`；以及吸收马尔可夫链经典原典 **John G. Kemeny & J. Laurie Snell (1960 / 1976)** *Finite Markov Chains* (Springer, `ISBN: 978-0-387-90192-3`) `[R12]`。
- **核心贡献**：
  - `Case Handling` `[R13]` 与 Swenson 的 `Adaptive Case Management (ACM)` `[R15]` 指出：知识工作者的协作锚点不是预设流水线，而是围绕完整上下文与权责角色的 **`Case`（案卷）**。
  - **OMG CMMN 1.1** `[R18]` 将其标准化为与 BPMN、DMN 并列的国际标准：顶层容器为 **`Case`**（含数据上下文 `CaseFile` 与计划模型 `CasePlanModel`），内含阶段 **`Stage`** 与计划项 **`PlanItem`**，由菱形守卫 **`Sentry`**（由事件触发部 `OnPart` 与布尔数据条件部 `IfPart` 组成，充当准入准则 `Entry Criterion` 或准出准则 `Exit Criterion`）驱动标准有限生命周期状态机（`Available → Active → Completed / Terminated / Failed / Suspended`）。
  - Kemeny & Snell `[R12]` 则严格证明：对任意具有瞬态子转移矩阵 $Q$（谱半径 $\rho(Q) < 1$）与吸收转移矩阵 $R$ 的有限吸收马尔可夫链，基本矩阵 $N = (I - Q)^{-1}$ 唯一存在，期望吸收步数为 $\mathbf{t} = N\mathbf{1}$，各吸收终态的首次到达概率矩阵为 $B = NR$。

---

### 1.3 巨人三：多智能体社会承诺协议与面向交互编程（Commitment Protocols & IOP in MAS）

#### （1）对心智主义 ACL（FIPA-ACL）的批判与社会承诺形式化
- **一手原典**：**Munindar P. Singh (1998)** *"Agent Communication Languages: Rethinking the Principles"* (*IEEE Computer*, 31(12), 40–47, `DOI: 10.1109/2.735849`) `[R19]`；**Munindar P. Singh (1999)** *"An Ontology for Commitments in Multiagent Systems: Toward a Unification of Normative Concepts"* (*Artificial Intelligence and Law*, 7(1), 97–113, `DOI: 10.1023/A:1008319631231`) `[R20]`；对照标准 **FIPA (2002)** *FIPA Communicative Act Library Specification* (`SC00037J`) 与 *FIPA Request Interaction Protocol Specification* (`SC00026H`) `[R21]`。
- **核心贡献**：传统 FIPA-ACL `[R21]` 虽然标准化了 22 种言语行为原语（`inform`、`request`、`query-if`、`propose`、`accept-proposal`、`refuse`、`failure` 等），却用不可观测的**私有心智状态**（模态逻辑中的信念 $B_i$ 与意图 $I_i$）定义前置条件与理性效果。Singh `[R19]` 一针见血地证明了**心智语义在开放异构智能体系统中的不可审计性**（没有任何外部裁判能检验一个黑盒智能体或大模型的「真实内部意图」），主张将通信语义建立在**公开可观测、可追责的社会承诺（Social Commitments）**之上：
  $$C(\text{debtor}, \text{creditor}, \text{antecedent}, \text{consequent})$$
  即债务方（`debtor`）在组织上下文中向债权方（`creditor`）负有义务：一旦前件（`antecedent`）成立，必须促成后件（`consequent`）成立；并定义了 `create`、`discharge`、`cancel`、`release`、`delegate`、`assign` 六大规范算子 `[R20]`。

#### （2）承诺有限状态生命周期与面向交互编程（IOP：BSPL → Cupid → Tosca → Azorus）
- **一手原典**：
  - **Pınar Yolum & Munindar P. Singh (2002)** *"Flexible Protocol Specification and Execution: Applying Event Calculus Planning using Commitments"* (*AAMAS '02*, 527–534, `DOI: 10.1145/544862.544867`) `[R22]`；
  - **Munindar P. Singh (2011)** *"Information-Driven Interaction-Oriented Programming: BSPL, the Blindingly Simple Protocol Language"* (*AAMAS 2011*, 491–498) `[R23]`；
  - **Amit K. Chopra & Munindar P. Singh (2015)** *"Cupid: Commitments in Relational Algebra"* (*AAAI-15*, 2052–2059) `[R24]`；
  - **Thomas C. King, Akın Günay, Amit K. Chopra, & Munindar P. Singh (2017)** *"Tosca: Operationalizing Commitments Over Information Protocols"* (*IJCAI-17*, 256–264, `DOI: 10.24963/ijcai.2017/37`) `[R25]`；
  - **Amit K. Chopra, Samuel H. Christie V, & Munindar P. Singh (2020)** *"An Evaluation of Communication Protocol Languages for Engineering Multiagent Systems"* (*Journal of Artificial Intelligence Research, JAIR*, 69, 1351–1393, `DOI: 10.1613/jair.1.12212`) `[R26]`；
  - **Amit K. Chopra, Matteo Baldoni, Samuel H. Christie V, & Munindar P. Singh (2025)** *"Azorus: Commitments over Protocols for BDI Agents"* (*AAMAS 2025*, 490–499) 及姊妹篇 **Matteo Baldoni et al. (2025)** *"Orpheus: Engineering Multiagent Systems via Communicating Agents"* (*AAAI-25*, 39(22), 23135–23143, `DOI: 10.1609/aaai.v39i22.34478`) `[R27]`。
- **核心脉络与同本系统的架构边界对比**：
  - Chopra 与 Singh 在 `Cupid` `[R24]` 中在关系事件库上形式化了带时限社会承诺的**有限规范生命周期**：`Conditional`（条件未触发）$\to$ `Active / Detached`（前件成立、义务生效）$\to$ 终态 **`Satisfied`（履约完成）** / **`Violated`（超期违约）** / **`Expired`（前件窗口失效）**。
  - 在架构拓扑上，Singh 与 Chopra 的 **IOP 谱系（`BSPL` `[R23]`、`Tosca` `[R25]`、`JAIR 2020` `[R26]`、`Azorus` `[R27]`）**面向的是**跨组织、无中心账本、无共享全局时钟的去中心化点对点（Decentralized P2P）自治智能体网络**——其最难的理论挑战是在异步乱序消息下防止双方对承诺状态产生分裂推断（即 *commitment alignment* `[R25]`）。
  - 相反，**企业内部人机协同治理平台**天然拥有两项宝贵的结构不变量：① **单一权威只追加事件总账（`EventLog`）与统一服务端时钟（`@nexus/timers`）**；② **明确的制度化科层与机械质量门禁**（系统管理员 $\succ$ 工程管理员 $\succ$ 沙盒执行会话 / 提交者）。利用这两项企业内不变量，本系统无需引入高复杂度的点对点异步对齐协议，而是构建**中心过闸球权总账（`Stalker`）+ 三维组织方向权限切片（`up | peer | down | clock`）**，用 $O(1)$ 纯函数同时解决「唯一球权归属（$b_t$）」「权威单向结案（`declare` 禁 `up`）」与「权威时钟违约锁死（`clock` 触发 `expired` 固化 `breachedAt`）」。

---

### 1.4 巨人四：2024–2026 大模型时代的最新交汇前沿（防止撞车，划清创新边界）

#### （1）Agentic BPMS（A-BPMS）与 *"No AI Without PI"*（2023–2026）
- **一手原典**：
  - **Marlon Dumas et al. (2023)** *"AI-Augmented Business Process Management Systems: A Research Manifesto"* (*ACM Transactions on Management Information Systems*, 14(1), Art. 11, `DOI: 10.1145/3576047`) `[R28]`；
  - **Wil M. P. van der Aalst (2025)** *"No AI Without PI! Object-Centric Process Mining as the Enabler for Generative, Predictive, and Prescriptive Artificial Intelligence"* (`arXiv:2508.00116`) `[R37]`；
  - **Marlon Dumas, Fredrik Milani, & David Chapela-Campa (2026)** *"Agentic Business Process Management Systems"* (`arXiv:2601.18833`) `[R39]`；
  - **Diego Calvanese, ..., Marlon Dumas, ..., Stefanie Rinderle-Ma, ..., Barbara Weber (2026)** *"Agentic Business Process Management: A Research Manifesto"* (`arXiv:2603.18916`) `[R41]`。
- **前沿定位与空白**：van der Aalst `[R37]` 警示，脱离形式化**流程智能（Process Intelligence, PI）**直接部署生成式 AI 会导致「流程盲目性（process mindlessness）」——大模型只会加速混乱与违规流程。Dumas 等在 2026 年的两篇纲领文献 `[R39, R41]` 中正式提出 **A-BPMS / Agentic BPM**，定义了自治流程智能体的四大支柱：**受框定的自治（Framed Autonomy）**、**可解释性（Explainability）**、**会话可执行性（Conversational Actionability）**与**受控自适应**。然而，这两篇文献均属于**宏观研究宣言与分层参考愿景**，尚未给出一个可将异构人类与智能体动作同态压缩到统一小规模矩阵并直接导出吸收马尔可夫闭式指标的具体状态代数。

#### （2）语言智能体认知记忆分类学：CoALA 的 `Episodic Memory`（TMLR 2024）
- **一手原典**：**Theodore R. Sumers, Shunyu Yao, Karthik Narasimhan, & Thomas L. Griffiths (2024)** *"Cognitive Architectures for Language Agents (CoALA)"* (*Transactions on Machine Learning Research, TMLR*, Feb. 2024, `arXiv:2309.02427`) `[R29]`。
- **前沿定位**：Sumers 等将认知科学中 Tulving 的人类记忆模型引入大模型智能体，严格区分短期 **Working Memory（工作记忆）**与三类长期记忆：**① Episodic Memory（情景记忆：按时间序列存储过往具体任务周期的事件轨迹、交互经历与成败结果反馈）**、**② Semantic Memory（语义记忆：静态世界事实与领域知识）**、**③ Procedural Memory（程序记忆：技能代码、规则与模型权重）** `[R29]`。这一权威分类直接为本系统的四层解耦提供了认知科学坐标：`modules/literature` 固化存储的封存案卷轨迹与四层因果链（`L1..L4`）及人工现实反馈标签（`valid / false_positive`），在认知架构上正是**组织与智能体共享的制度化情景记忆（Organizational Episodic Memory）**，而 `modules/cybernetics` 的版本化规则则是**显式程序记忆（Procedural Memory）**。

#### （3）2024–2026 将 FSM、SOP 与言语行为引入 LLM 多智能体的最新代表作
- **一手原典（全部核实真实 arXiv 编号与顶会出处）**：
  1. **SOP 与自由对话失效实证**：**Sirui Hong et al. (2024)** *MetaGPT* (*ICLR 2024 Oral*, `arXiv:2308.00352`) `[R30]` 将线性标准作业程序（SOP）编码进角色提示词；**Mert Cemri, ..., Ion Stoica, Matei Zaharia, & Joseph E. Gonzalez (2025)** *"Why Do Multi-Agent LLM Systems Fail?"* (**MAST**, `arXiv:2503.13657`) `[R34]` 对 7 大主流框架逾 1,600 条真实轨迹做实证解剖，归纳出系统设计、智能体失调与任务核验三大类 **14 种失效模式**——其中最突出的正是**缺乏外部核验闸导致的过早自判完工、无休止追问死循环与角色越权**。
  2. **有限状态机（FSM）约束 LLM 执行**：
     - **Yiran Wu et al. (2024)** *"StateFlow: Enhancing LLM Task-Solving through State-Driven Workflows"* (`arXiv:2403.11322`) `[R31]`：将单任务求解建模为状态驱动工作流，分离过程锚定与子任务求解；
     - **Yao Zhang, Xiaogeng Liu, & Chaowei Xiao (2025)** *"MetaAgent: Automatically Constructing Multi-Agent Systems Based on Finite State Machines"* (*ICML 2025*, `arXiv:2507.22606`) `[R36]`：根据任务描述自动为每个任务合成专属 FSM 以管控多智能体流转与回溯；
     - **Yutao Sun, Haokun Li, Mingshuai Chen, et al. (2026)** *"Keeping LLM Agents on Procedure: Executable Finite-State Control for Long-Horizon Instruction Fidelity"* (`arXiv:2611.10884`) `[R42]`：揭示长程运行中纯提示词 SOP 必然发生「流程漂移（procedure drift）」，提出将可执行 FSM 置于模型上下文窗口之外，在工具调用、状态转移与轮次结束三处做外部运行时强拦截。
     - **同本工作的关键差异**：`StateFlow` `[R31]`、`MetaAgent` `[R36]` 与 Sun et al. `[R42]` 构造的均是**任务特化（task-specific）的业务步骤状态机**（例如 SQL 编写是 5 态 FSM，账户批处理是另一套 7 态 FSM）。由于不同业务任务的 FSM 状态集合彼此异构、不可通约（incommensurable），它们**无法在组织全局层面跨异构事务聚合出统一的转移频次矩阵与吸收马尔可夫预测核**。
  3. **言语行为与智能体互操作协议**：
     - **Samuele Marro, ..., Michael J. Wooldridge, & Philip Torr (2024)** *"A Scalable Communication Protocol for Networks of Large Language Models"* (**Agora**, `arXiv:2410.11905`) `[R32]`；**Bingyu Yan et al. (2025)** *"Beyond Self-Talk: A Communication-Centric Survey of LLM-Based Multi-Agent Systems"* (`arXiv:2502.14321`) `[R33]`；
     - **Abul Ehtesham, Aditi Singh, Gaurav Kumar Gupta, & Saket Kumar (2025)** *"A Survey of Agent Interoperability Protocols: MCP, ACP, A2A, and ANP"* (`arXiv:2505.02279`) `[R35]`：系统梳理 Google / Linux 基金会 **Agent-to-Agent (A2A)** 等互操作协议的任务传输态（`submitted / working / input-required / completed / failed`）——A2A 解决的是**跨容器任务传输管道**，并不建模组织科层权限、死线违约锁死或吸收马尔可夫可预测性（本协议 `@nexus/stalker` 正是架设在 A2A 传输态之上的组织协调语义层）；
     - **Costin Bădică et al. (2025)** *"Contemporary Agent Technology: LLM-Driven Advancements vs Classic Multi-Agent Systems"* (`arXiv:2509.02515`) `[R38]`：反思经典符号 MAS（FIPA-ACL / BDI）与大模型脚手架（scaffolding）的融合趋势；
     - **Sunil Prakash (2026)** *"From Debate to Deliberation: Structured Collective Reasoning with Typed Epistemic Acts"* (`arXiv:2603.11781`) `[R40]`：引入源自言语行为理论的 **14 类认知行为（typed epistemic acts）**规范多模型集体辩论与分歧收敛（DCI）。*差异边界*：Prakash `[R40]` 聚焦于**平级多模型在单次会议内的认知观点辩论（epistemic deliberation）**，不含企业纵向权威裁决切片、带死线履约承诺、免手工平台事件投影及长期组织案卷归档。

---

## 第二部分：权威术语对照与定名裁决表（零造词规范）

### 2.1 为什么国际标准一致严格区分 `Case`、`Trace / Episode`、`Speech Act` 与 `Event`？

在撰写英文与中文学术论文时，若混用「事件」「任务」「会话」「公文」或自造本土隐喻词，会导致审稿人产生严重的本体论困惑。复盘 **IEEE Std 1849-2016/2023 (XES)** `[R17]`、**OMG CMMN 1.1** `[R18]`、**Searle / Winograd LAP** `[R3, R4]`、**Singh 社会承诺** `[R20, R24]` 与 **CoALA** `[R29]`，五大经典体系之所以严格区分这四个层级，是因为它们对应四个不可折叠的数学维度：

1. **`Case`（案例 / 案卷）—— 组织权责与目标的「有界实例容器」**
   - 一桩完整的企业事务（如「合同客户资料整改 #402」或「生产服务连续掉线排障 #19」）可能跨越数小时至数周，涉及提交人、工程管理员、OpenHands 隔离沙盒、发布流水线与外部探针多个主体，包含多轮澄清、拆解、返工与验收。它既不是单次瞬时发生的 `Event`，也不是死板预设路径的 `Workflow`，更不是单次容器聊天 `Session`。在 IEEE XES `[R17]` 与 OMG CMMN 1.1 `[R18]` 中，这唯一标准化的名称就是 **`Case`**。
2. **`Trace`（形式轨迹）/ `Episode`（情景轨迹）—— 同一 `Case` 在时间轴上的「全序路径」**
   - 当一个 `Case` 在状态空间上演化时，它留下的有限时间序列 $\sigma = \langle \hat{e}_1, \hat{e}_2, \dots, \hat{e}_T \rangle$ 在自动机、时序逻辑（DECLARE `[R14]`）与流程挖掘（XES `[R17]`）中标准定名为 **`Trace`**；当该闭合序列连同因果上下文（`L1..L4`）与现实成败反馈（`valid / false_positive`）存入历史馆供组织与智能体检索复盘时，在语言智能体认知架构（CoALA `[R29]`）中标准定名为 **`Episode`（构成 `Organizational Episodic Memory`）**。
3. **`Speech Act`（言语行为）+ `Normative Boundary State`（规范边界态）—— 商空间上的「有限等价类字母表」**
   - 矩阵的 8 个行列基元 $\mathcal{X} = \{\text{Op}, \text{Qu}, \text{Rq}, \text{Dr}, \text{Pl}, \text{Rp}, \text{Dc}, \text{Ex}\}$ 不是某次具体发生的时间戳记录，而是对无限业务动作做同态商化（quotienting）后的**有限制度行为类别**（在 XES 中充当标准化的高层 `Activity` 字母表）。其中前 7 项（`Op..Dc`）严格对应 Searle `[R3]` 与 LAP `[R4]` 的 **`Speech Acts`（言语行为 / `Communicative Acts` `[R21]`）**；第 8 项 `Expired`（`Ex`）由客观时钟算子在 $d_t \le t_{\text{now}}$ 时触发，在本体论上并非某人说出的话语，而是 Chopra & Singh `[R24]` 定义的**社会承诺规范违约边界态（`Normative Expiration / Breach State`）**。在论文中显式点明「7 类言语行为 + 1 类时钟触发的承诺违约边界态构成 8 态受守卫状态基」，能够彻底杜绝形式语义审稿人挑出类别范畴错误（category error）。
4. **`Event`（原子事件）—— 物理时间轴上的「不可变发生点」**
   - 物理世界中某年某月某秒发生的一条领域日志（`EventLog` 中的 `sessions.receipt.recorded` 或 `R223` 摄入的 `kuma.service.down`）是原始 **`Domain Event`** $e \in \mathcal{E}_{\text{raw}}$；经同态投影器过闸写入追溯账本的一步状态跃迁（`stalker_steps` 行）则是 **`Projected Speech-Act Step / Protocol Event`** $\hat{e}_t$。

### 2.2 权威术语对照与论文定名裁决总表

下表确立论文中英文标准定名、国际标准出处、代码实体映射及**严禁写入论文的自造词/禁用隐喻**：

| 序号 | 概念层级与数学符号 | 论文推荐英文定名（零造词） | 论文推荐中文定名 | 直接继承的国际标准 / 权威原典 | 对应本仓代码实体 | 严禁使用的混淆词或本土隐喻 |
|---:|---|---|---|---|---|---|
| 1 | 有始有终的一整桩企业事务实例 $c$ | **`Case`**（首现写 *Organizational Case*） | **案卷 / 案例** | IEEE Std 1849-2016/2023 (XES) `[R17]`；OMG CMMN 1.1 `[R18]`；Swenson ACM `[R15]` | 在途：`stalker_items`；归档：`literature_cases` | 禁称「事件」（与原子 Event 混淆）；禁任何古代公文隐喻 |
| 2 | 同一 `Case` 的有序状态跃迁有限序列 $\sigma = \langle \hat{e}_1, \dots, \hat{e}_T \rangle$ | **`Trace`**（形式化/挖掘节）/ **`Episodic Trace`**（记忆检索节） | **轨迹 / 情景轨迹** | IEEE Std 1849-2016 `<trace>` `[R17]`；DECLARE $\text{LTL}_f$ `[R14]`；CoALA `[R29]` | `stalker_steps`（按 `item_id` 升序）与 `literature_entries` | 禁称「聊天记录（Chat History）」或「流水账」 |
| 3 | 业务工作面或外部探针产生的瞬时原始事实 $e \in \mathcal{E}_{\text{raw}}$ | **`Domain Event`**（外部监控入库称 *Telemetry Event*） | **领域事件 / 遥测事件** | IEEE Std 1849-2016 `<event>` `[R17]`；DDD / Event Sourcing 通例 | `EventLog` 事件流、`R223` `POST /api/v1/literature/ingest` | 禁与整桩 `Case` 混为一谈 |
| 4 | 八态基中的前 7 类制度交际动作 $\{ \text{Op}, \text{Qu}, \text{Rq}, \text{Dr}, \text{Pl}, \text{Rp}, \text{Dc} \}$ | **`Speech Acts`**（或 *Illocutionary / Communicative Acts*） | **言语行为** | Searle (1976) `[R3]`；Winograd & Flores (1986) `[R4]`；FIPA `SC00037J` `[R21]` | `STALKER_MATRIX_STATES[0..6]` | 禁称「七类公文信」或任何旧式衙门文书隐喻 |
| 5 | 第 8 态时钟超期违约状态 $\text{Ex}$ | **`Temporal Breach / Expiration State`** | **超期违约边界态** | Singh (1999) `[R20]`；Chopra & Singh (2015) `Violated / Expired` `[R24]` | `STALKER_MATRIX_STATES[7]` (`"expired"`，`breachedAt`) | 禁把客观时钟超时伪称为某人发出的「言语话语」 |
| 6 | 矩阵零元 $A_{i,j} = 0$ 构成的非法跳步锁死 | **`Zero-Entry Transition Prohibitions`**（*Declarative Negative Constraints*） | **矩阵零元转移禁令** | Pesic & van der Aalst (2007) DECLARE 负向约束 `[R14]` | `STALKER_TRANSITION_MATRIX[i][j] === 0` | 禁称「硬编码死流程」（实为保留多分支自由的负向约束） |
| 7 | 五元组运行时受控状态 $S_t = (x_t, b_t, d_t, k_t, h_t)$ | **`Guarded Case State Tuple`**（守卫条件称 *Transition Guards*） | **五元组受守卫案卷状态** | OMG CMMN 1.1 `Sentry` (`OnPart` + `IfPart`) `[R18]`；扩展有限状态自动机（EFSM） | `StalkerGuardTuple`（`packages/stalker/src/types.ts`） | 禁省去计数器守卫把系统简化为无记忆纯正则图 |
| 8 | 当前唯一负有下一步推进义务的角色 $b_t$ | **`Turn Holder`** / **`Active Obligor`** | **当前球权持有方 / 当值责任方** | Winograd & Flores 会话轮次 `[R4]`；Singh 承诺债务方 `Debtor` `[R20]` | `ballWith: StalkerBallHolder`、`GET /stalker/my-ball` | 禁与消息投递路由器（Dispatcher/Broker）混淆 |
| 9 | 组织上下级、平级与系统时钟四类触发通道 $d \in \{\text{up}, \text{peer}, \text{down}, \text{clock}\}$ | **`Organizational Authority & Clock Slices`** | **三维组织权威方向与时钟切片** | Searle (1976) 宣告类制度权威前提 `[R3]`；组织控制论分层 | `STALKER_DIRECTION_SLICE`、`isDirectionPermitted` | 禁退化为无权限区分的对称点对点边 |
| 10 | 由平台真实业务动作免手工推导言语行为步进 $\Phi: \mathcal{E}_{\text{raw}}^* \to \mathcal{X}^*$ | **`Deterministic Homomorphic Event Projection`** | **确定性同态事件投影** | 代数自动机同态映射；针对 Suchman (1994) `[R10]` 的零打标税工程解 | `deriveStepsFromReceipt`、`deriveClosureSteps`、`projector*.ts` | 禁描述为「自然语言大模型意图猜测分类」（实为确定性契约映射） |
| 11 | 非法步进被 $O(1)$ 拦截后返回的精确合法下句单 | **`Symbolic Guard Rejection with Pruned Valid-Next Set`** | **带精确合法下句集的符号退件单** | Sun et al. (2026) 外部可执行 FSM 拦截 `[R42]`；神经符号自纠反馈 | `AdvanceStalkerFailure` (`{ code, expectedNext }`) | 禁任何封建批示隐喻词 |
| 12 | 只追加不可篡改案卷与因果检索库（`Literature`） | **`Organizational Episodic Memory & Case Archive`** | **组织情景记忆库 / 案卷文献馆** | CoALA `Episodic Memory` `[R29]`；IEEE XES Event Log Repository `[R17]` | `modules/literature`（`literature_cases`、`/why` 四层溯源） | 禁与在途工作队列或规则触发总线混名 |

### 2.3 可直接用于论文正文的标准化定义句式（中英双语锚点）

- **英文标准表述（供 *Preliminaries / Problem Formulation* 直接采用）**：
  > *"Following IEEE Std 1849 (XES) `[R17]` and OMG CMMN 1.1 `[R18]`, we model each end-to-end organizational affair anchored in human division of labor as a bounded **Case** $c$. Rather than forcing human participants to manually author speech-act tags—a practice famously critiqued by Suchman `[R10]`—raw platform **Domain Events** $e \in \mathcal{E}_{\text{raw}}$ are deterministically mapped via a homomorphic projection $\Phi$ onto a finite **Trace** $\sigma = \langle \hat{e}_1, \dots, \hat{e}_T \rangle$ over an $8 \times 8$ **Guarded Speech-Act State Space** $\mathcal{X} = \mathcal{X}_{\text{trans}} \cup \mathcal{X}_{\text{abs}}$, comprising six transient communicative acts (`opinion`, `query`, `request`, `directive`, `pledge`, `report`) `[R3, R4]` and two absorbing/normative boundary states (`declare`, `expired`) `[R12, R24]`. Closed traces are immutably persisted in an archival repository serving as **Organizational Episodic Memory** `[R29]`."*
- **中文标准表述**：
  > 「遵循 IEEE Std 1849 (XES) `[R17]` 与 OMG CMMN 1.1 `[R18]` 国际标准，本文将企业中以人的分工与权责经历为锚点的一整桩有始有终的事务形式化为一个有界**案卷（Case）** $c$。平台底层产生的原始**领域事件（Domain Events）**经确定性同态投影算子 $\Phi$ 免手工映射为 **$8 \times 8$ 受守卫言语行为状态基** $\mathcal{X}$（含 6 个在途言语行为瞬态 `[R3, R4]` 与 `declare` 宣告封存、`expired` 超期违约 2 个规范吸收边界态 `[R12, R24]`）上的有限**轨迹（Trace）** $\sigma$，并在结案后封存至不可篡改的**组织情景记忆文献馆（Organizational Episodic Memory）** `[R29]`。」

---

## 第三部分：站在巨人肩膀上的「不造轮子清单」与「真正属于我们的 3 个增量创新限定」

### 3.1 「不造轮子清单」：论文中必须显式归功前人、绝不越界声称原创的 6 项基石

审稿人最反感把几十年前的经典成果包装成新概念。在论文 *Introduction* 与 *Related Work* 中，以下 6 项必须明确声明为**直接继承自巨人**的理论底座：

1. **不声称发明了言语行为分类学与「请求—承诺—汇报—宣告」协作闭环**：`opinion / report`（断言类）、`query / request / directive`（指令类）、`pledge`（承诺类）、`declare`（宣告类）的语用学根基完全归功于 Searle (1976) `[R3]`，其在组织协同状态网中的闭环演化归功于 Winograd & Flores (1986) `Conversation for Action` `[R4]` 与 Medina-Mora et al. (1992) `ActionWorkflow` `[R9]`。
2. **不声称发明了 `Case / Trace / Event / Activity` 日志层级与生命周期守卫概念**：四层事件日志本体完全遵循 `IEEE Std 1849-2016/2023 (XES)` `[R17]` 与 van der Aalst `[R16]`；案卷容器与事件/条件守卫概念承接 `Case Handling` `[R13]`、Swenson `ACM` `[R15]` 与 `OMG CMMN 1.1`（`Case` / `Sentry`）`[R18]`。
3. **不声称发明了「用负向禁令约束松散流程」的声明式工作流哲学**：通过禁止非法跳步（而非写死唯一流程图）来兼顾合规性与知识工作灵活性的思想源头归功于 Pesic, Schonenberg, & van der Aalst (2007) 的 `DECLARE` `[R14]`。
4. **不声称发明了社会承诺的「激活—履约—超期违约」规范语义**：用公开可审计的义务与死线替代不可观测的心智状态，完全继承自 Singh (1998, 1999) `[R19, R20]` 与 Chopra & Singh (2015) `Cupid` `[R24]`。
5. **不声称发明了吸收马尔可夫链基本矩阵公式**：分块转移矩阵 $P = \begin{bmatrix} Q & R \\ \mathbf{0} & I \end{bmatrix}$、基本矩阵 $N = (I - Q)^{-1}$、期望吸收步数 $\mathbf{t} = N\mathbf{1}$ 与吸收概率 $B = NR$ 是 Kemeny & Snell (1960/1976) `[R12]` 的经典概率论定理。
6. **不声称发明了底层智能体任务传输协议与认知情景记忆分类**：容器级智能体执行态直接兼容 A2A 互操作协议 `[R35]`；长期案卷经验库作为情景记忆的认知定位直接引用 Sumers et al. (2024) `CoALA` `[R29]`。

---

### 3.2 真正属于我们的 3 个增量创新限定（及适用边界）

在剥离上述前人基石后，本系统在 CSCW、BPM 与 LLM 多智能体交叉处拥有 **3 个边界清晰、数学可证、代码已落地的增量创新贡献**：

#### 增量创新一：免手工写信的平台动作同态投影 + $O(1)$ 神经符号退件单 —— 从工程机制上破解 1994 Suchman–Winograd 经典死结

- **前人未解的张力**：
  - 在人类协同侧，Winograd (1994) `[R11]` 证明大规模组织不可或缺言语行为「承诺会计总账」，但 *The Coordinator* 要求人类手工给每封消息打言语行为标签，触发了 Grudin `[R7]` / Bullen & Bennett `[R8]` 的「成本—收益错位」与 Suchman (1994) `[R10]` 批判的「前置意图盘查与官僚规训抵触」，导致 LAP 在工业界沉寂三十年。
  - 在大模型多智能体侧，Cemri et al. (2025, MAST) `[R34]` 与 Sun et al. (2026) `[R42]` 证明，完全放任大模型自由对话或仅靠上下文提示词维持 SOP，必然出现过早自判完工、无休止追问拉扯与长程漂移。
- **我们的核心机制**：提出**非对称双通道过闸架构（Zero-Tax Homomorphic Projection + Neuro-Symbolic Guard Rejection）**：
  1. **面向人类与平台确定性工作面——免手工同态投影（彻底消除人类打标税）**：系统正式废除一切手工撰写言语行为信件的接口（退役 `POST /api/letters`），由只读订阅 `EventLog` 的投影引擎将人类与系统的**自然业务动作**（提交反馈意见、入队派单、启动隔离沙盒、提交 6 键完工回执、代码合入与七步发布、外部监控探针恢复绿灯）确定性地同态映射为 $8 \times 8$ 矩阵上的合法步进序列。针对无改码轻案自动结案或在 `query` / `pledge` 态遭遇外部权威收口（此时矩阵零元红线严格锁死 $A[\text{Qu},\text{Dc}]=0$ 与 $A[\text{Pl},\text{Dc}]=0$），证明并实现了**通用两步过闸收口引理（`deriveClosureSteps`）**：利用 $A[\text{Qu},\text{Rp}]=1, A[\text{Pl},\text{Rp}]=1$ 且 $A[\text{Rp},\text{Dc}]=1$ 的代数性质，原子补记一步客观事实汇报 `report` 再同事务落锤 `declare`，做到**零手工打标负担、零矩阵死角、100% 证据链完整**。这一机制正面回应并化解了 Suchman (1994) `[R10]` 的批判：人类无需自我审查话语类别，却自动享有 Winograd `[R11]` 所追求的全局球权与死线透明账本。
  2. **面向自主智能体与受控扩展步进——外部 $O(1)$ 符号守卫与精确剪枝退件单**：当 LLM 智能体尝试推进状态却触犯矩阵零元禁令、方向越权或计数上限时，置于模型上下文之外的纯函数 `advanceStalker` 以 $O(1)$ 时间拦截，并返回携带**动态剪枝后精确合法下句集合 `expectedNext`**（自动剔除 $k_t \ge 2$ 时的 `query` 与 $h_t \ge H_{\max}$ 时的跳数边）的结构化退件单，使大模型无需盲猜即可在单轮内完成合法自纠（如满 2 次提问仍阻塞时自动升格为带候选方案的 `request` 请示）。

#### 增量创新二：嵌入三维组织权威切片与有界计数守卫的跨事务通用 $8 \times 8$ 商代数 —— 打通异构事务到统一吸收马尔可夫核 $N = (I_6 - Q)^{-1}$ 的可通约桥梁

- **前人局限**：
  - 经典 LAP（CfA `[R4]`、ActionWorkflow `[R9]`）与去中心化社会承诺协议（`BSPL / Tosca / Azorus` `[R23, R25, R27]`）均建立在**双边扁平角色（Customer–Performer / Debtor–Creditor）**之上，未在同一矩阵代数内刻画企业科层中「向上请示（`up`）—平级协同（`peer`）—向下指令与权威验收（`down`）—客观时钟裁决（`clock`）」的**方向权限非对称性**。
  - 2024–2026 的 `StateFlow` `[R31]`、`MetaAgent` (*ICML 2025*) `[R36]` 与 Sun et al. `[R42]` 为每类具体任务构造各异的业务步骤 FSM，导致状态空间随任务变化而碎片化，**跨业务事务之间状态不可通约**，无法在组织全局层面建立统一的随机过程预测模型。
- **我们的核心机制**：
  1. **全组织统一的商状态空间与三维方向权限切片**：将新产品研发、代码排障、资料整改等任意异构事务统一同态压缩至固定的有序八态基 $\mathcal{X} = [\text{Op}, \text{Qu}, \text{Rq}, \text{Dr}, \text{Pl}, \text{Rp} \mid \text{Dc}, \text{Ex}]$，并在转移矩阵 $A \in \{0,1\}^{8\times 8}$ 上正交叠加方向切片守卫：机械锁死 **`declare` 仅对向下权威切片 `down` 或平台机械核验闸（`gateVerified = true`）开放**（从代数上根绝执行方或大模型自判完工 `[R34]`），锁死 **`expired` 仅对系统时钟算子 `clock` 在 $d_t \le t_{\text{now}}$ 时开放**并永久固化 `breachedAt` 违约时间戳（后续仅允许上级 `down` 切片下达救援 `directive` 或 `declare` 收口，违约历史永不擦除）。
  2. **有界守卫诱导的谱收敛与闭式马尔可夫可预测性**：五元组 $S_t = (x_t, b_t, d_t, k_t, h_t)$ 通过连问上限 $k_t < 2$、纵向转呈/拆解/打回返工跳数上限 $h_t < H_{\max}$ 以及 `pledge` 强制未来有限死线，消除了无界在途死循环。正是因为所有异构 `Case` 被同态压缩至**同一个 6 瞬态 + 2 吸收边界基**，系统得以直接在全组织或单工程实证步进样本上通过 $6 \times 6$ 列主元高斯-约旦消元求解 $N = (I_6 - Q)^{-1}$、期望剩余步数 $\mathbf{t} = N\mathbf{1}_6$ 与首次办结/超期吸收概率 $B = NR$（并对冷启动空样本或纯内环奇异样本显式安全回退 `computable: false`，绝不产出伪精度数值）。
- **诚实的适用边界声明（论文 *Limitations / Threats to Validity* 必备）**：一阶吸收马尔可夫指标是对组织实证转移频率的**聚合宏观无记忆近似**（微观单案卷跳转同时受 $k_t, h_t$ 有限计数记忆调制），且在样本稀疏期依赖最小样本量保护与奇异矩阵回退，论文应将其严格界定为**组织治理与风险预警的实证可预测性基线（empirical predictability baseline）**，而非替代微观确定性守卫的硬判决器。

#### 增量创新三：面向 A-BPMS「受框定自治」的四层正交无环治理架构（`Protocol Kernel` $\perp$ `Scoreboard` $\perp$ `Episodic Archive` $\perp$ `Circuit-Breaking Cybernetics`）

- **前人局限**：2025–2026 的 `No AI Without PI` `[R37]` 与 `A-BPMS` 研究宣言 `[R39, R41]` 提出了流程智能约束智能体自治的愿景，但传统企业治理引擎常把「在途状态追踪」「历史归档」与「自动化规则派单」揉成双向调用的中心总线，极易引发多智能体级联触发风暴（cascading trigger storms），或者走向另一个极端——把「人在环上（human-in-the-loop）」异化为「所有常规排障一律停在人工审批单前」的官僚主义拥堵。
- **我们的核心机制**：给出 `A-BPMS`「受框定自治（Framed Autonomy）」的一个**编译期可验证单向无环（`apps → modules → packages`）的四层正交参考架构**：
  1. **零 I/O 纯代数协议核（`@nexus/stalker`）** $\perp$ **只记账吹哨、绝不当派单邮差的球权计分牌（`modules/stalker`）** $\perp$ **零规则、零派单副作用的不可篡改组织情景记忆与 `L1..L4` 因果溯源馆（`modules/literature`）** $\perp$ **去官僚化控制芯核（`modules/cybernetics`）**，各层之间仅通过只追加 `EventLog` 单向解耦，彻底杜绝隐式超级总线。
  2. **三道硬熔断 + 分级人类确认红线（「人在环上 $\neq$ 事事审批」）**：控制芯核通过**① 同指纹时间冷却窗、② 因果跳数硬上限（$\text{hop} \le 3$）、③ 同卷/同对象在途唯一互斥索引**三道确定性熔断根除智能体自激风暴；在熔断护栏内，单服务生产掉线（经外部监控桥连续 2 次失败防抖与整机离线防刷屏合并后）**免人工审批直接唤醒开发面隔离沙盒自动定位修码**，并通过提交 `status: "blocked"` 带结构化 `asks` 的 6 键回执自然停靠在人工预览与跨机发版门槛前；唯有跨面修改生产模型路由表等高危治理动作，才由数据库级 `CHECK` 约束与部分唯一索引强制进入两阶段 CAS 人工确认单。

---

## 附录：经一手核验的参考文献与国际标准全表

1. **`[R1]`** Austin, J. L. (1962). *How to Do Things with Words*. Oxford University Press (Clarendon Press) / Harvard University Press.
2. **`[R2]`** Searle, J. R. (1969). *Speech Acts: An Essay in the Philosophy of Language*. Cambridge University Press.
3. **`[R3]`** Searle, J. R. (1976). A Classification of Illocutionary Acts. *Language in Society*, 5(1), 1–23. https://doi.org/10.1017/S0047404500006837
4. **`[R4]`** Winograd, T., & Flores, F. (1986; paperback ed. 1987). *Understanding Computers and Cognition: A New Foundation for Design*. Ablex Publishing / Addison-Wesley.
5. **`[R5]`** Winograd, T. (1987–1988). A Language/Action Perspective on the Design of Cooperative Work. *Human-Computer Interaction*, 3(1), 3–30.
6. **`[R6]`** Flores, F., Graves, M., Hartfield, B., & Winograd, T. (1988). Computer Systems and the Design of Organizational Interaction. *ACM Transactions on Office Information Systems (TOIS)*, 6(2), 153–172. https://doi.org/10.1145/42282.42284
7. **`[R7]`** Grudin, J. (1988). Why CSCW Applications Fail: Problems in the Design and Evaluation of Organizational Interfaces. In *Proceedings of the 1988 ACM Conference on Computer-Supported Cooperative Work (CSCW '88)* (pp. 85–93). ACM. https://doi.org/10.1145/62266.62273
8. **`[R8]`** Bullen, C. V., & Bennett, J. L. (1990). Learning from User Experience with Groupware. In *Proceedings of the 1990 ACM Conference on Computer-Supported Cooperative Work (CSCW '90)* (pp. 291–302). ACM. https://doi.org/10.1145/99332.99362
9. **`[R9]`** Medina-Mora, R., Winograd, T., Flores, R., & Flores, F. (1992). The ActionWorkflow Approach to Workflow Management Technology. In *Proceedings of the 1992 ACM Conference on Computer-Supported Cooperative Work (CSCW '92)* (pp. 281–288). ACM. https://doi.org/10.1145/143457.143475 *(Expanded journal version in The Information Society, 1993, 9(4), 391–404.)*
10. **`[R10]`** Suchman, L. (1994). Do Categories Have Politics? The Language/Action Perspective Reconsidered. *Computer Supported Cooperative Work (CSCW)*, 2(3), 177–190. https://doi.org/10.1007/BF00749015
11. **`[R11]`** Winograd, T. (1994). Categories, Disciplines, and Social Coordination. *Computer Supported Cooperative Work (CSCW)*, 2(3), 191–197. https://doi.org/10.1007/BF00749016
12. **`[R12]`** Kemeny, J. G., & Snell, J. L. (1960; reprint ed. 1976). *Finite Markov Chains*. D. Van Nostrand / Springer-Verlag. ISBN: `978-0-387-90192-3`.
13. **`[R13]`** van der Aalst, W. M. P., Weske, M., & Grünbauer, D. (2005). Case Handling: A New Paradigm for Business Process Support. *Data & Knowledge Engineering*, 53(2), 129–162. https://doi.org/10.1016/j.datak.2004.07.003
14. **`[R14]`** Pesic, M., Schonenberg, H., & van der Aalst, W. M. P. (2007). DECLARE: Full Support for Loosely-Structured Processes. In *Proceedings of the 11th IEEE International Enterprise Distributed Object Computing Conference (EDOC 2007)* (pp. 287–298). IEEE. https://doi.org/10.1109/EDOC.2007.4384001
15. **`[R15]`** Swenson, K. D. (Ed.). (2010). *Mastering the Unpredictable: How Adaptive Case Management Will Revolutionize the Way That Knowledge Workers Get Things Done*. Meghan-Kiffer Press. ISBN: `978-0-929652-12-2`.
16. **`[R16]`** van der Aalst, W. M. P. (2016). *Process Mining: Data Science in Action* (2nd ed.). Springer. ISBN: `978-3-662-49850-7`. https://doi.org/10.1007/978-3-662-49851-4
17. **`[R17]`** IEEE Standards Association. (2016; revised 2023). *IEEE Std 1849-2016: IEEE Standard for eXtensible Event Stream (XES) for Achieving Interoperability in Event Logs and Event Streams*. https://doi.org/10.1109/IEEESTD.2016.7740858 *(Revised as IEEE Std 1849-2023, https://doi.org/10.1109/IEEESTD.2023.10267858).*
18. **`[R18]`** Object Management Group (OMG). (2016). *Case Management Model and Notation (CMMN)*, Version 1.1 (OMG Document `formal/2016-12-01`). https://www.omg.org/spec/CMMN/1.1/
19. **`[R19]`** Singh, M. P. (1998). Agent Communication Languages: Rethinking the Principles. *IEEE Computer*, 31(12), 40–47. https://doi.org/10.1109/2.735849
20. **`[R20]`** Singh, M. P. (1999). An Ontology for Commitments in Multiagent Systems: Toward a Unification of Normative Concepts. *Artificial Intelligence and Law*, 7(1), 97–113. https://doi.org/10.1023/A:1008319631231
21. **`[R21]`** Foundation for Intelligent Physical Agents (FIPA). (2002). *FIPA Communicative Act Library Specification* (`SC00037J`) & *FIPA Request Interaction Protocol Specification* (`SC00026H`). http://www.fipa.org/specs/fipa00037/ & http://www.fipa.org/specs/fipa00026/
22. **`[R22]`** Yolum, P., & Singh, M. P. (2002). Flexible Protocol Specification and Execution: Applying Event Calculus Planning using Commitments. In *Proceedings of the 1st International Joint Conference on Autonomous Agents and Multiagent Systems (AAMAS '02)* (pp. 527–534). ACM. https://doi.org/10.1145/544862.544867
23. **`[R23]`** Singh, M. P. (2011). Information-Driven Interaction-Oriented Programming: BSPL, the Blindingly Simple Protocol Language. In *Proceedings of the 10th International Conference on Autonomous Agents and Multiagent Systems (AAMAS 2011)* (pp. 491–498). IFAAMAS.
24. **`[R24]`** Chopra, A. K., & Singh, M. P. (2015). Cupid: Commitments in Relational Algebra. In *Proceedings of the 29th AAAI Conference on Artificial Intelligence (AAAI-15)* (pp. 2052–2059). AAAI Press. ISBN: `978-1-57735-700-1`.
25. **`[R25]`** King, T. C., Günay, A., Chopra, A. K., & Singh, M. P. (2017). Tosca: Operationalizing Commitments Over Information Protocols. In *Proceedings of the 26th International Joint Conference on Artificial Intelligence (IJCAI-17)* (pp. 256–264). https://doi.org/10.24963/ijcai.2017/37
26. **`[R26]`** Chopra, A. K., Christie V, S. H., & Singh, M. P. (2020). An Evaluation of Communication Protocol Languages for Engineering Multiagent Systems. *Journal of Artificial Intelligence Research (JAIR)*, 69, 1351–1393. https://doi.org/10.1613/jair.1.12212
27. **`[R27]`** Chopra, A. K., Baldoni, M., Christie V, S. H., & Singh, M. P. (2025). Azorus: Commitments over Protocols for BDI Agents. In *Proceedings of the 24th International Conference on Autonomous Agents and Multiagent Systems (AAMAS 2025)* (pp. 490–499). https://www.ifaamas.org/Proceedings/aamas2025/pdfs/p490.pdf *(Paired with Baldoni, M., Christie V, S. H., Singh, M. P., & Chopra, A. K., 2025, Orpheus: Engineering Multiagent Systems via Communicating Agents, AAAI-25, 39(22), 23135–23143, https://doi.org/10.1609/aaai.v39i22.34478).*
28. **`[R28]`** Dumas, M., Fournier, F., Limonad, L., Marrella, A., Montali, M., Rehse, J.-R., Accorsi, R., Calvanese, D., De Giacomo, G., Fahland, D., Gal, A., La Rosa, M., Völzer, H., & Weber, I. (2023). AI-Augmented Business Process Management Systems: A Research Manifesto. *ACM Transactions on Management Information Systems (TMIS)*, 14(1), Article 11. https://doi.org/10.1145/3576047
29. **`[R29]`** Sumers, T. R., Yao, S., Narasimhan, K., & Griffiths, T. L. (2024). Cognitive Architectures for Language Agents (CoALA). *Transactions on Machine Learning Research (TMLR)*, Feb. 2024. https://arxiv.org/abs/2309.02427
30. **`[R30]`** Hong, S., Zhuge, M., Chen, J., Zheng, X., Cheng, Y., Wang, J., Zhang, C., Wang, Z., Yau, S. K. S., Lin, Z., Zhou, L., Ran, C., Xiao, L., Wu, C., & Schmidhuber, J. (2024). MetaGPT: Meta Programming for A Multi-Agent Collaborative Framework. In *12th International Conference on Learning Representations (ICLR 2024, Oral)*. https://arxiv.org/abs/2308.00352
31. **`[R31]`** Wu, Y., Yue, T., Zhang, S., Wang, C., & Wu, Q. (2024). StateFlow: Enhancing LLM Task-Solving through State-Driven Workflows. *arXiv preprint*. https://arxiv.org/abs/2403.11322
32. **`[R32]`** Marro, S., La Malfa, E., Wright, J., Li, G., Shadbolt, N., Wooldridge, M. J., & Torr, P. (2024). A Scalable Communication Protocol for Networks of Large Language Models (Agora). *arXiv preprint*. https://arxiv.org/abs/2410.11905
33. **`[R33]`** Yan, B., Zhou, Z., Zhang, L., Zhang, L., Zhou, Z., Miao, D., Li, Z., Li, C., & Zhang, X. (2025). Beyond Self-Talk: A Communication-Centric Survey of LLM-Based Multi-Agent Systems. *arXiv preprint*. https://arxiv.org/abs/2502.14321
34. **`[R34]`** Cemri, M., Pan, M. Z., Yang, S., Agrawal, L. A., Chopra, B., Tiwari, R., Keutzer, K., Parameswaran, A., Klein, D., Ramchandran, K., Zaharia, M., Gonzalez, J. E., & Stoica, I. (2025). Why Do Multi-Agent LLM Systems Fail? (MAST). *arXiv preprint*. https://arxiv.org/abs/2503.13657
35. **`[R35]`** Ehtesham, A., Singh, A., Gupta, G. K., & Kumar, S. (2025). A Survey of Agent Interoperability Protocols: Model Context Protocol (MCP), Agent Communication Protocol (ACP), Agent-to-Agent Protocol (A2A), and Agent Network Protocol (ANP). *arXiv preprint*. https://arxiv.org/abs/2505.02279
36. **`[R36]`** Zhang, Y., Liu, X., & Xiao, C. (2025). MetaAgent: Automatically Constructing Multi-Agent Systems Based on Finite State Machines. In *Proceedings of the 42nd International Conference on Machine Learning (ICML 2025)*. https://arxiv.org/abs/2507.22606
37. **`[R37]`** van der Aalst, W. M. P. (2025). No AI Without PI! Object-Centric Process Mining as the Enabler for Generative, Predictive, and Prescriptive Artificial Intelligence. *arXiv preprint*. https://arxiv.org/abs/2508.00116
38. **`[R38]`** Bădică, C., Bădică, A., Ganzha, M., Ivanović, M., Paprzycki, M., Selișteanu, D., & Wrona, Z. (2025). Contemporary Agent Technology: LLM-Driven Advancements vs Classic Multi-Agent Systems. *arXiv preprint*. https://arxiv.org/abs/2509.02515
39. **`[R39]`** Dumas, M., Milani, F., & Chapela-Campa, D. (2026). Agentic Business Process Management Systems. *arXiv preprint*. https://arxiv.org/abs/2601.18833
40. **`[R40]`** Prakash, S. (2026). From Debate to Deliberation: Structured Collective Reasoning with Typed Epistemic Acts. *arXiv preprint*. https://arxiv.org/abs/2603.11781
41. **`[R41]`** Calvanese, D., Casciani, A., De Giacomo, G., Dumas, M., Fournier, F., Kampik, T., La Malfa, E., Limonad, L., Marrella, A., Metzger, A., Montali, M., Amyot, D., Fettke, P., Polyvyanyy, A., Rinderle-Ma, S., Sardiña, S., Tax, N., & Weber, B. (2026). Agentic Business Process Management: A Research Manifesto. *arXiv preprint*. https://arxiv.org/abs/2603.18916
42. **`[R42]`** Sun, Y., Li, H., Chen, M., Li, G., Wang, Z., Qin, S., & Yin, J. (2026). Keeping LLM Agents on Procedure: Executable Finite-State Control for Long-Horizon Instruction Fidelity. *arXiv preprint*. https://arxiv.org/abs/2611.10884
