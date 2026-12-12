workspace "Nexus 平台架构 (v26)" "基于 nexus2 main (80c7ee4) 全量落地代码基线（前端三界面彻底物理分离 [应用门户 /apps · 开发者工作台 /dev · 平台/服务器控制台] × 后端 Prod+Dev 双物理底座，23 个业务模块 + 9 个基础包 [含 packages/ontology] + 2 个应用 [apps/web 31 路由 / apps/api 272 操作 · 219 契约路径] + 五层正交治理与企业本体模块 [ontology / stalker / literature / cybernetics 已落地 + 仅 hall 占位]）构建 Wave 7 纯粹客观事实本体 (Is) × DEMO 交际球权与时钟 × 过程相变史 × 控制芯核统一护栏与闭环控制 (Ought) 全量落地架构" {

    !impliedRelationships false

    configuration {
        scope softwaresystem
    }

    model {
        properties {
            "structurizr.groupSeparator" "/"
        }

        // === L1: 平台角色与外部系统 ===
        group "入站 · 平台用户与角色" {
            project_admin = person "工程管理员 (开发者)" "具体工程（如证书工程）管理员：经 /dev 开发者工作台改码/预览/发版，经独立平台/服务器控制台赋权协作者、查拓扑血缘并在 prod 管理本工程用户访问权。" "Implemented"
            regular_user = person "普通用户" "all/prod 根路径 / 自动落 /apps 应用门户（主导航固定 2 项 [应用大厅 / ?open=<id> 动态切换 ← 应用列表 + 我的意见]，零管理菜单污染）；自建新工程直落 /dev 自动晋升该工程管理员。" "Implemented,ProdFace"
            system_admin = person "系统管理员" "全平台最高治理角色：经独立平台/服务器控制台（智能治理 ≤6 [含 /ontology 企业本体] + 资源与身份 ≤7，含独立 /system）在 dev 管控全局开发权、Skill/MCP 目录、组织拓扑、企业本体、意见分拣与芯核审批，在 prod 管控全局访问权、并号与容灾。" "Implemented"
        }
        group "入站 · 身份认证源" {
            enterprise_oidc = softwareSystem "企业 OIDC IdP" "统一身份提供方，经授权码回调注入单点登录身份并完成后端校验。" "External,Implemented"
        }
        group "入站 · 监控与外部事件源" {
            uptime_kuma = softwareSystem "自建监控 Uptime-Kuma" "同机自建的独立可用性观测系统（非 Nexus 内核代码仓）：tools/kuma-bridge.ts 防抖合并推宕机/恢复事件入库，平台本机只读拉取状态页。" "External,Implemented"
            external_event_sources = softwareSystem "外部机器事件源 (R223)" "自动化脚本、外部探测器与自带 AI (BYOA)：持 nx_lit_ Bearer 令牌推送 R223 UTF-8 机器事件，或持 nxgw_ 令牌接入统一 MCP 安全网关。" "External,Implemented,DevFace"
        }
        group "出站 · 托管运行与异地容灾" {
            hosted_app_servers = softwareSystem "在册托管业务应用生态" "平台托管的自建线上业务应用群（分布在边缘兼任机与在册集群），承接七步发布、鉴权保护、热备与数据工单。" "External,Implemented"
            cloud_object_storage = softwareSystem "云对象存储 COS" "异地容灾远端对象存储（零 SDK 分片上传、排除 registry、仅手动触发）。" "External,Implemented,ProdFace"
        }
        group "出站 · AI 模型推理上游" {
            upstream_ai_models = softwareSystem "上游 AI 模型服务" "集中式大模型推理上游，支撑会话代理、安检事后问、AI 网关中继与控制芯核分诊。" "External,Implemented"
        }

        nexus_platform = softwareSystem "Nexus 平台内核" "前后端完全分离的研发与托管应用平台：前端三界面彻底物理分离（应用门户 /apps · 开发者工作台 /dev · 平台/服务器控制台）× 后端 Prod+Dev 双物理底座、双通道 AI 沙盒、Skill/MCP 安全网关、0 常驻 Agent 组织拓扑、正交治理芯核与 Wave 7 企业操作型本体。" "Core,Implemented" {
            // === L2: 容器视图 (真实进程形态) ===
            group "自建功能域 · 前端与统一接入" {
                web_spa = container "前端 SPA (apps/web)" "前端三界面彻底物理分离（后端保持 Prod+Dev 双底座）：① 应用门户（/apps · nexus：all/prod 根 / 直落，固定 2 项 [应用大厅/?open=←应用列表 + 我的意见] 零管理污染 + 同步手势 _blank 跨区跳板）；② 开发者工作台（/dev · nexus · 开发者：dev 根 / 直落，工作台/待我接球/能力网关/文献馆/会话/回执 6 项零管理轮询）；③ 平台/服务器控制台（/prod、/cybernetics、/agent-topology、/ontology、/projects*、/servers*、/feedback、/people、/groups*、/data-map、/ai-gateway、/settings 与独立 /system，智能治理 ≤6 + 资源与身份 ≤7 按 faceMode×ConsoleRole 零 403 裁剪）。" "React / Vite / TanStack Router · 31 路由" "Implemented"
                edge_nginx = container "统一反代与鉴权网关 (Nginx)" "统一流量入口功能：托管 SPA 静态包、承接 Git CLI / OIDC / R223 事件 / BYOA MCP 入站、执行 auth_request 鉴权并分流。" "Nginx / TLS 1.3 / auth_request" "Implemented"
            }
            group "自建功能域 · 生产面治理核心 (prod · 每台生产机独立部署)" {
                prod_api_server = container "生产面 API 服务 (apps/api · prod)" "生产治理核心：统一认证、两级工程访问授权、五大业务域分组应用门户、face-bridge 跨面桥（名单/换票/意见/AI 路由下发）、AI 网关、热备、数据地图、工单与容灾扩展。" "Node 24+ / Hono · NEXUS_FACE_MODE=prod" "Implemented,ProdFace"
                prod_db_storage = container "生产面关系库 & 热备/工单存储" "生产治理域持久化存储：独立关系库与 EventLog、0600 平台注册表快照、定时热备归档与工单暂存。" "PostgreSQL / PGlite / 0600 快照" "Database,Implemented,ProdFace"
            }
            group "自建功能域 · 开发面研发中枢 (dev · 全局唯一发版源)" {
                dev_api_server = container "开发面 API 引擎 (apps/api · dev)" "研发与治理中枢：双通道 AI 会话、mcp-gateway（能力目录、客观 mutability 标签登记与 JSON-RPC 传输管道）、agent-topology（0 常驻组织编制、角色指派与客观接球 SLA）、队列、安检、七步发布、预览中继，以及追溯 DEMO 事务树、文献馆相变史、控制芯核 cybernetics（全站唯一护栏与闭环控制）与 ontology 纯客观事实本体图谱。" "Node 24+ / Hono · NEXUS_FACE_MODE=dev" "Implemented,DevFace"
                preview_runtime = container "服务端预览池 & OpenHands / AI 沙盒引擎" "单实例常驻 OpenHands Agent Server 与可插拔无头适配器：创建与 /resume 唤醒双路径自动挂载 mcp-gateway 工程生效 Skill 与 MCP 配置，并承载预览端口池。" "OpenHands Agent Server (常驻) + 预览端口池" "Implemented,DevFace"
                dev_db_storage = container "开发面关系库 & Git 裸仓存储" "开发研发域持久化存储：独立数据库（含追溯 DEMO 事务树、文献馆多业务域与 5×5 相变史、芯核游标、AES-256-GCM 代持密钥、拓扑 DAG 及 ontology_objects/snapshots/edges 图谱表）、工程 Git 裸仓与文档分片。" "PostgreSQL / PGlite / Git Bare" "Database,Implemented,DevFace"
            }
            group "自建功能域 · 在册托管应用运行时" {
                hosted_apps_runtime = container "在册托管业务应用群" "平台承载的自建线上业务应用功能域（非外部第三方）：受网关 auth_request 保护，由开发面发布投产，由生产面热备/工单治理。" "自建业务服务与业务库 (独立于 prod/dev 内核)" "Implemented"
            }
            group "自建功能域 · 独立可用性监控" {
                uptime_kuma_runtime = container "Uptime-Kuma (每机一份) + kuma-bridge (驻 Dev 机)" "① 每台服务器各跑本机 127.0.0.1:8290 无头 Kuma（各 Prod 本机直读）；② kuma-bridge 单独驻留在 Dev 开发机上，跨机拉取各台 Kuma 心跳并向同机 Dev 推告警。" "每机 :8290 Kuma + Dev 机本机 kuma-bridge" "Implemented"
            }

            // === L3: 全模块依赖全景 (apps / modules / packages) ===
            l3_components_container = container "Nexus 模块架构全景 (L3)" "全仓业务模块、定制扩展、正交治理与企业本体模块及底层基础包" "TypeScript Monorepo" "InternalView" {
                group "前端与应用入口 (apps/* · 按 faceMode 装配)" {
                    apps_web = component "前端 SPA" "前端三界面彻底物理分离（31 条路由，仅经 @nexus/api-client 对话）：① 应用门户（/apps · nexus：固定 2 项 [应用大厅/←应用列表 + 我的意见] 零管理污染 + 同步手势 _blank 跳板）；② 开发者工作台（/dev · nexus · 开发者：6 项纯研发菜单零管理轮询）；③ 平台/服务器控制台（智能治理 ≤6 [含 /ontology 企业本体] + 资源与身份 ≤7 含独立 /system，按 faceMode×ConsoleRole 零 403 裁剪）。" "React / Vite / TanStack Router · 31 路由" "Implemented"
                    apps_api = component "后端组合根" "唯一组合根 compose.ts：保持 Prod+Dev 双物理底座，挂载中间件栈、按 NEXUS_FACE_MODE 过滤路由、无环装配全量模块与优雅启停，零业务。" "Hono / OpenAPIHono / Node 24+" "Implemented"
                }
                group "Dev 与 Prod 共用底座 (两类机器均挂载 · 各自独立建库)" {
                    mod_system = component "系统信息" "Dev 机与 Prod 机各自挂载的本机健康探测 (/health)、版本信息与进程启动登记（前端对应平台控制台独立 /system 页）。" "modules/system (Dev & Prod 共用)" "Implemented"
                    mod_identity = component "身份与会话" "双面共用（独立落库）：Prod 管身份、企业 OIDC 与 auth_request 验票；Dev 管研发会话、跨面无口令同步用户与 Git 令牌。" "modules/identity (Dev & Prod 共用)" "Implemented"
                    mod_projects = component "工程与两级权限" "两级管理员与协作者门禁矩阵：Dev 全量挂载（建项晋升工程管理员、协作者赋权、裸仓 /git/*）；Prod 挂载工程级用户访问授权。" "modules/projects (两级管理员 + 裸仓)" "Implemented"
                    mod_face_bridge = component "跨面协同桥" "Prod ⇄ Dev 跨面协同桥：HMAC-SHA256 + Nonce 防重放机间鉴权、无口令名单同步、60s 一次性换票（原生支持同步手势 _blank 跳 /dev、/cybernetics、/projects）、意见双向流转及跨面 AI 网关路由下发。" "modules/face-bridge (HMAC + Outbox)" "Implemented"
                    mod_event_log = component "事件日志" "Dev 机与各 Prod 机本机数据库的事件落点（events 表），同事务追加写；Dev 机的 events 表同时作为语义本体图谱、追溯、控制芯核与文献馆游标源。" "modules/event-log (Dev & Prod 共用)" "Database,Implemented"
                }
                group "仅 Dev 开发机挂载模块 (NEXUS_FACE_MODE=prod 屏蔽)" {
                    mod_sessions = component "AI 会话与沙盒核心" "双通道（长保留问答会话 + 改码工作沙盒七步 CAS 合入）、常驻 OpenHands / Claude 适配器、6 键回执，并在创建与 /resume 唤醒双路径自动挂载 mcp-gateway 工程能力。" "modules/sessions (OpenHands / 多适配器)" "Implemented,DevFace"
                    mod_queue = component "任务队列" "任务入队（含判重键与安检）、10 秒派发器、完成检测、收场回调与工位回收。" "modules/queue" "Implemented,DevFace"
                    mod_inspection = component "安全检查" "规则层 9 类凭据同步安检闸 + 可选模型层事后问，统一保护会话、队列、文献馆、能力网关与组织拓扑。" "modules/inspection" "Implemented,DevFace"
                    mod_servers = component "服务器登记" "在册服务器、组可见性、SSH/假执行器与保活探测（prod 停保活，保留只读消费）。" "modules/servers" "Implemented,DevFace"
                    mod_deploy = component "发布与回退" "工程绑定服务器、七步发布与自动回退、健康探活、合并自动发布与一键回退。" "modules/deploy" "Implemented,DevFace"
                    mod_project_docs = component "工程文档" "分片上传、工程文件管理、路径穿越防护墙与定时清扫循环。" "modules/project-docs" "Implemented,DevFace"
                    mod_app_tasks = component "托管应用投递" "按工程签发 256 位 Bearer 令牌、零读体守卫、两级原子限频与直通任务队列入队。" "modules/app-tasks" "Implemented,DevFace"
                    mod_batch_dispatch = component "多工程批量派单" "面向已登录开发者的多工程通用批量派单、逐工程可见性过滤与异常隔离逐项回报。" "modules/batch-dispatch" "Implemented,DevFace"
                    mod_preview_relay = component "服务端预览中继" "7 条控制路由 + /preview/{slug}/* 同源 HTTP/WS 反代中继、端口池单飞监管与 30m 空闲回收。" "modules/preview-relay" "Implemented,DevFace"
                    mod_mcp_gateway = component "统一 Skill & MCP 安全网关" "两级能力目录、AES-256-GCM 代持密钥、SSRF 防护、OpenHands 双路径挂载与 BYOA nxgw_ JSON-RPC 安全传输执行管道（零自管策略引擎）；Wave 7 边界校准：仅登记工具纯客观物理特征标签 mutability (read_only / reversible_write / critical_write) 与 targetObjectTypes，转发 tools/call 前经组合根闭包向 modules/cybernetics 请求统一护栏裁决。" "modules/mcp-gateway" "Implemented,DevFace"
                    mod_agent_topology = component "全系统职能 Agent 组织拓扑" "0 常驻声明式组织拓扑（工程叶子自动物化、DAG 防环 level≤4、8×8 hop≤3 受控派单）；Wave 7 边界校准：回归纯粹组织上下级编制、角色指派与岗位客观接球 SLA 时限声明（response_sla_seconds 直喂 Stalker 初始死线），零私设权限白名单或护栏拦截引擎。" "modules/agent-topology" "Implemented,DevFace"
                }
                group "Prod 生产服务模块 (服务线上门户、网关、热备与工单)" {
                    mod_portal = component "应用门户与生产台" "极简应用门户 (/apps) 与服务器生产管理台 (/prod) 模块：五大企业业务域分组 (category)、壳内全幅沉浸舞台 /apps?open=<id>（侧栏动态切换 ← 应用列表退回）、保活原位意见抽屉、待我回应提醒条与零组授权告警，配合三界面分离实现门户零管理菜单污染。" "modules/portal" "Implemented,ProdFace"
                    mod_ai_gateway = component "AI 网关" "集中式 OpenAI 兼容模型中继、能力路由表、后台探活与单事务用量账本（零他模块依赖）。" "modules/ai-gateway" "Implemented,ProdFace"
                    mod_feedback = component "意见池" "意见提交、点赞、分拣、接受入队与任务收场写回（prod 模式屏蔽 acceptFeedback）。" "modules/feedback" "Implemented"
                    mod_backup = component "生产备份编排" "工程数据手动与每日定时热备、本机 0600 注册表快照、运行账本与数据地图备份来源。" "modules/backup" "Implemented,ProdFace"
                    mod_data_map = component "数据地图" "工程数据声明、落点测量、完整性审计、权威库推导与备份汇总（不发事件）。" "modules/data-map" "Implemented,ProdFace"
                    mod_data_jobs = component "数据工单" "导入导出收件、排队、派工交接、Range 取件与暂存盘清扫（含 9 条 /api/datajobs 兼容面）。" "modules/data-jobs" "Implemented,ProdFace"
                }
                group "定制扩展 (按配置插拔)" {
                    mod_dr_extension = component "异地容灾与监控扩展" "零 SDK 云对象存储 COS Auth v5 手动容灾推云（严禁 registry）+ Uptime-Kuma 存活状态只读缓存；未配置零加载。" "modules/dr-extension" "Implemented,ProdFace"
                }
                group "正交治理与企业本体模块 (本体 / 追溯 / 文献馆 / 控制芯核 全量已落地 · 仅 hall 占位)" {
                    mod_ontology = component "企业语义本体 (Ontology)" "纯粹客观事实本体层（What Exists / Is）：订阅 EventLog 游标实时物化延续体状态表 ontology_objects（统一规范 URI nx://<type>/<id> 与客观生命期状态）、历史快照表 ontology_object_snapshots 及 O2O 依赖关系边表 ontology_edges（deployed_on / bound_to / governed_by / routes_via / exposes_tool / collaborates_with），零跨模块外键、绝不含任何权限/禁令/审批/拦截规则。" "modules/ontology" "Implemented,DevFace"
                    mod_stalker = component "在途任务追溯 (Stalker)" "DEMO 交际球权与时钟层（Who Holds the Ball · 只权威记账与吹哨，绝不当邮差）：ball_kind 纯化 4 类责任主体角色 × 独立 execution_stage 管道列剥离，激活 parent_item_id 父子并发挂起/唤醒事务树（不耗父单 hop_count）与 unaccepted_timeout vs pledge_breach 两类违约二分。" "modules/stalker" "Implemented,DevFace"
                    mod_literature = component "文献馆 (Literature)" "历史过程与相变记忆层（What Happened）：R223 入库、OCEL 多锚点、/facets 分面与校准打标；拆分锁定 origin_intent（立项初始意图永不覆写）→ intent_genre（最高秩演化阶段）计算 5×5 实证意图相变转移矩阵，升级 business_domains[] 多业务域共归属并与 nx://<type>/<id> 对象 E2O×O2O 穿透。" "modules/literature" "Implemented,DevFace"
                    mod_cybernetics = component "控制芯核 (Cybernetics)" "全系统唯一护栏、策略裁判与闭环纠偏芯核（Guardrails & Control / Ought）：三道防循环硬熔断、掉线自动派沙盒与跨面 AI 路由审批；综合 ontology 客观事实标签（工具 mutability、目标对象 URI）、调用方角色与 literature 5×5 相变风险，统一裁决 allow 放行 / deny 代码级物理硬拦截 / require_approval 挂入 cybernetics_approvals 待人工审批，并听取 stalker 超期吹哨闭环派单纠偏。" "modules/cybernetics" "Implemented,DevFace"
                    mod_hall = component "名人堂占位 (Hall)" "极简模块骨架占位：仅暴露 GET /api/v1/hall/status 无副作用占位状态，与语义本体、追溯、文献馆、控制芯核正交解耦。" "modules/hall" "Planned"
                }
                group "底层基础包 (packages/* · 零业务 · 9 个全量已落地含 packages/ontology)" {
                    pkg_api_client = component "契约客户端" "由 OpenAPI 3.1 自动生成的全量类型与类型安全请求客户端，前后端唯一共享契约。" "packages/api-client" "Implemented"
                    pkg_ui_kit = component "视觉界面件" "ADR 0004 设计系统底座（四级墨色/浅深双主题）与跨页基础组件。" "packages/ui-kit" "Implemented"
                    pkg_contracts = component "共享契约 Schema" "事件名/信封 Schema 与前后端共享基础 Zod Schema，不含业务与数据访问。" "packages/contracts" "Implemented"
                    pkg_http_kit = component "HTTP 路由约定" "访问级别声明（public/user/admin）、路由绑定与统一错误形状。" "packages/http-kit" "Implemented"
                    pkg_db = component "双驱动数据库" "进程内 PGlite 与真 PostgreSQL 双驱动接入、迁移执行与共享 Db 类型。" "packages/db" "Implemented"
                    pkg_timers = component "可测定时器" "unref 真定时器与测试拨表假实现，统一承载各模块后台循环与优雅启停。" "packages/timers" "Implemented"
                    pkg_stalker = component "追溯矩阵协议核" "8×8 守卫状态转移矩阵与吸收马尔可夫基本矩阵 N=(I-Q)⁻¹ 协议核；Wave 7 深化：纯化 4 类责任主体角色 × execution_stage 管道列、parent_item_id 嵌套挂起/唤醒与 unaccepted_timeout / pledge_breach 违约二分。" "packages/stalker" "Implemented"
                    pkg_ontology = component "本体契约核" "纯粹客观事实本体契约核（Is）：零依赖定义 nx://<type>/<id> 规范资源身份解析校验、延续体对象类型、O2O 结构谓词，以及工具/动作纯客观物理特征标签（mutability: read_only | reversible_write | critical_write 与 targetObjectTypes）；绝不含任何权限、禁令、审批或拦截规则。" "packages/ontology" "Implemented"
                    pkg_config = component "工程与架构闸" "全仓 tsconfig、lint/format 规则与 dependency-cruiser 单向依赖护栏。" "packages/config" "Implemented"
                }
            }

            // === O1: 企业操作型本体与统一护栏全景 (客观事实本体 Is × DEMO 球权时钟 × 过程相变史 × 控制芯核统一护栏 Ought) ===
            o1_ontology_container = container "O1 企业操作型本体与统一护栏全景：客观事实本体 (Is) × DEMO 事务树 × 过程相变史 × 控制芯核护栏 (Ought)" "休谟分界左→右正交闭环（Wave 7 全量落地基线）：① 纯粹客观事实本体 (What Exists / Is) → ② DEMO 球权与时钟 (Who Holds the Ball) → ③ 历史过程与 5×5 相变 (What Happened) → ④ 控制芯核唯一护栏与闭环纠偏 (Guardrails & Control / Ought)" "Enterprise Operational Ontology (4-Layer)" "InternalView" {
                group "列1 · 客观事实本体层（What Exists / Is）" {
                    o1_sem_event_log = component "EventLog 升序事件真相源" "全站业务写入、言行步进与机器遥测唯一追加写事件源：无锁升序游标同时驱动客观事实本体物化、DEMO 追溯总账、文献馆与控制芯核。" "modules/event-log · events 表同事务追加" "Database,Implemented"
                    o1_sem_mod_ontology = component "企业客观事实本体与 O2O 图谱" "只中立描述客观事实：订阅 EventLog 游标物化 ontology_objects 延续体状态表（nx://<type>/<id>）、ontology_object_snapshots 历史快照与 ontology_edges O2O 依赖关系图（deployed_on / bound_to / governed_by / routes_via / exposes_tool / collaborates_with），零跨模块外键、绝不含权限/禁令/审批规则。" "modules/ontology · ontology_objects & edges" "Database,Implemented,DevFace"
                    o1_sem_pkg_ontology = component "规范资源身份与客观特征契约核" "零依赖客观事实契约包：定义 nx://<type>/<id> 资源身份解析校验、O2O 结构谓词，以及工具/动作纯客观物理特征标签（mutability: read_only | reversible_write | critical_write 与 targetObjectTypes）；绝不含任何权限、禁令、审批或拦截规则。" "packages/ontology · nx:// URI · 客观 mutability" "Implemented"
                }
                group "列2 · DEMO 球权与时钟层（Who Holds the Ball）" {
                    o1_coord_mod_stalker = component "DEMO 角色剥离与嵌套事务树" "只权威记账与吹哨：ball_kind 纯化 4 类责任角色（system_admin / project_admin / agent_role / submitter + none）× execution_stage（idle / queued / in_sandbox / awaiting_child）管道列剥离，激活 parent_item_id 父子并发挂起/唤醒事务树（不耗父单 hop_count）。" "modules/stalker · 4 类角色 × execution_stage" "Database,Implemented,DevFace"
                    o1_coord_pkg_stalker = component "8×8 矩阵核与两类违约二分" "保持 8×8 吸收马尔可夫数学核 N=(I-Q)⁻¹ 预测不变：超期违约态 Ex 经 breach_kind 精确二分 unaccepted_timeout（立约前未接单超时）与 pledge_breach（立约承诺后跳票违约），只记账吹哨。" "packages/stalker · N=(I-Q)⁻¹ · breach_kind" "Implemented"
                }
                group "列3 · 历史过程与相变层（What Happened）" {
                    o1_epi_literature_cases = component "多业务域与 E2O 情景案卷" "案卷升级为 business_domains[] 多业务域标签数组支持跨部门多职能域共归属；OCEL 对象锚点统一携带 nx://<type>/<id> 与 modules/ontology 实现 E2O × O2O 双向穿透。" "modules/literature · business_domains[] × nx://" "Database,Implemented,DevFace"
                    o1_epi_phase_matrix = component "双意图列锁定与 5×5 相变矩阵" "拆分锁定立项初始意图 origin_intent（永不覆写）与当前最高秩演化阶段 intent_genre，记录每次升格相变并实时输出 5×5 实证意图相变转移矩阵，为控制芯核提供历史相变风险依据。" "modules/literature · origin_intent → intent_genre" "Implemented,DevFace"
                }
                group "列4 · 统一护栏与闭环控制层（Guardrails & Ought）" {
                    o1_ctrl_agent_topology = component "纯粹组织编制与客观接球 SLA" "回归纯粹声明式组织上下级编制、角色指派、8×8 hop≤3 受控派单与岗位客观接球 SLA 时限声明（response_sla_seconds 直喂 Stalker 初始死线）；零私设权限白名单或护栏拦截引擎。" "modules/agent-topology · 上下级编制 · 角色 · 接球 SLA" "Implemented,DevFace"
                    o1_ctrl_mcp_gateway = component "能力目录与 JSON-RPC 安全传输管道" "回归纯粹能力目录与 JSON-RPC 2.0 安全传输执行管道（零自管策略）：登记工具客观 mutability 事实标签与 targetObjectTypes，转发 tools/call 前向 modules/cybernetics 请求统一护栏裁决并按裁决放行或物理阻断。" "modules/mcp-gateway · 登记客观 mutability · 问询芯核" "Implemented,DevFace"
                    o1_ctrl_cybernetics = component "全系统唯一护栏裁判与闭环控制芯核" "全平台唯一护栏与策略裁判（Ought）：综合 ontology 客观事实标签（工具 mutability、目标对象 URI）、调用方角色与 literature 5×5 相变风险，统一裁决 allow 放行 / deny 代码级物理硬拦截 / require_approval 挂入 cybernetics_approvals 待人工审批，并听取 stalker 超期吹哨执行闭环派单纠偏。" "modules/cybernetics · allow / deny / require_approval" "Implemented,DevFace"
                }
            }

            // === D1: 追溯协议与 Stalker 球权/死线监控节点 (D1 / D1S) ===
            d1_protocol_container = container "D1-1 七类信：智能体三维行为语法与 8×8 状态转移网" "DEMO 言语行为三维方向（↔ 平级 · ↑ 请示 · ↓ 指令）6 在途态 + 2 吸收终态与 8×8 守卫矩阵（保持 N=(I-Q)⁻¹ 不变）：支持 parent_item_id 父子嵌套挂起/唤醒与 breach_kind 两类违约二分" "3D Speech-Act 8x8 Guarded Matrix" "InternalView" {
                group "列1 · 横向来源与问询域（↔ 平级 / 外部）" {
                    d1_state_opinion = component "意见 (Op · 横向诉求/观点)" "外部或平级输入诉求与观点；严禁 Op→Op 口水对喷；6 路合法出口：向来源提问 / 事实汇报 / 立约承诺 / 越权请示 / 拆解指令 / 权威宣告。" "A[Op,*] → Qu|Rp|Pl|Rq|Dr|Dc · 禁 Op→Op 对喷" "Implemented"
                    d1_state_query = component "提问 (Qu · 事实求证 / 子提问单)" "求证客观事实或澄清边界（反问守卫 k≤2，满 2 次强制升格请示）；Wave 7 支持父单立约后经 parent_item_id 派生并发子提问单（不耗父单 hop_count），吸收后自动唤醒父单。" "A[Qu,*] → Rp|Op|Qu(k≤2)|Rq · 支持 parent_item_id" "Implemented"
                }
                group "列2 · 纵向权威与裁决域（↑ 请示 / ↓ 指令）" {
                    d1_state_request = component "请示 (Rq · 越权求裁 / 子请示单)" "超权或遇分歧带候选方案向上级求裁（禁未批先承诺）；Wave 7 支持主责立约后经 parent_item_id 派生子请示单（父单挂 awaiting_child），子单入吸收态自动唤醒父单。" "↑ 向上求裁 · 禁未批先承诺 · 支持 parent_item_id" "Implemented"
                    d1_state_directive = component "指令 (Dr · 目标与期限下达)" "上级向下级下达明确目标与期限；6 路合法出口：下级立约承诺 / 提问澄清 / 异议请示改令 / 拆解子指令 / 短任务一步汇报 / 上级撤令宣告。" "↓ 权威派令 · A[Dr,*] → Pl|Qu|Rq|Dr|Rp|Dc" "Implemented"
                }
                group "列3 · 执行立约与交付域（当前 / 下级执行 Agent）" {
                    d1_state_pledge = component "承诺 (Pl · 立约挂 dt & 派生子单)" "主责角色立约强制挂死线 dt（禁 Pl→Pl 刷死线、禁 Pl→Dc 自结）；Wave 7 立约后可派生 Rq/Qu 子单并将父单挂于 awaiting_child（不消耗父单 hop_count），子单吸收后唤醒父单。" "禁 Pl→Pl/Pl→Dc · 派生子单父挂 awaiting_child" "Implemented"
                    d1_state_report = component "汇报 (Rp · 客观事实与证据)" "交付客观事实、证据或执行结果；合法出口：权威或机械闸核验通过转宣告 / 打回发返工指令(h≤H 熔断) / 验收提问追问 / 暴露新风险升格请示。" "A[Rp,*] → Dc|Dr(h≤H)|Qu(k≤2)|Rq" "Implemented"
                }
                group "列4 · 吸收终态与死线收敛（谱半径 ρ(Q)<1 零黑洞）" {
                    d1_state_declare = component "宣告 (Dc · 闭合吸收态)" "仅权威向下切片 A(↓) 与机械核验闸可触发（办结 / 接纳 / 驳回）；球权归零、本卷永久封存；若为 parent_item_id 子单进入吸收态则自动唤醒 awaiting_child 父单。" "A[Dc,*]=0 全零吸收行 · 子单吸收唤醒父单" "Implemented"
                    d1_state_expired = component "超期违约 (Ex · 两类违约二分)" "保持 8×8 吸收马尔可夫数学核 N=(I-Q)⁻¹ 不变：dt≤0 触发 Ex 并经 breach_kind 两类违约二分——立约前未接单超时记 unaccepted_timeout，立约承诺后跳票记 pledge_breach。" "unaccepted_timeout vs pledge_breach · N=(I-Q)⁻¹" "Implemented"
                }
            }
            d1s_stalker_container = container "D1-2 Stalker 中心监控：A2A 分层、矩阵过闸与人类追溯视图" "架在 A2A 执行态之上的 DEMO 交际治理层：ball_kind 纯化 4 类责任角色 × execution_stage 管道列剥离，激活 parent_item_id 父子并发挂起/唤醒事务树与 unaccepted_timeout / pledge_breach 违约二分" "A2A Layering & Stalker Central Ledger" "InternalView" {
                group "列1 · 多智能体与平台交互源（底层对齐 A2A 任务态）" {
                    d1s_source_a2a_agents = component "研发沙盒与拓扑职能 Agent (A2A 执行态)" "常驻 OpenHands 沙盒、组织拓扑受控派单（含岗位客观接球 SLA 时限）与协作 Agent：底层兼容 A2A 任务态，顶层行为投射为 DEMO 七类言语行为。" "A2A submitted/working/input-required/completed/failed" "Implemented,DevFace"
                    d1s_source_cross_platform = component "跨面意见、发版核验与数据工单" "跨 Prod/Dev 意见双向流转、合入预览发版与生产数据工单：真实业务动作自动投射为顶层七类言语行为并绑定 nx:// 目标对象。" "face-bridge · feedback · deploy · data-jobs" "Implemented"
                    d1s_source_kuma_subprojects = component "Kuma 遥测告警与独立业务子工程" "多机 Kuma 掉线/恢复遥测与引入追溯协议包的独立托管业务子工程：底层传输协议与顶层治理矩阵正交解耦。" "tools/kuma-bridge.ts · 任意托管业务子工程" "Implemented"
                }
                group "列2 · packages/stalker（8×8 矩阵与 DEMO 协议核）" {
                    d1s_pkg_matrix_gate = component "8×8 守卫转移矩阵闸 (packages/stalker)" "零依赖协议核：O(1) 拦截非法跳步；Wave 7 纯化责任角色 ball_kind (system_admin/project_admin/agent_role/submitter+none) 并剥离管道列 execution_stage (idle/queued/in_sandbox/awaiting_child)。" "4 类 ball_kind × 4 态 execution_stage 剥离" "Implemented"
                    d1s_pkg_pure_derivation = component "嵌套事务树推导 & 马尔可夫数学核" "纯函数推导球权、parent_item_id 子单派生（父挂 awaiting_child 不耗父单 hop_count）与子单吸收唤醒；保持 8×8 吸收马尔可夫基本矩阵 N=(I-Q)⁻¹ 不变。" "parent_item_id 树 · breach_kind · N=(I-Q)⁻¹" "Implemented"
                }
                group "列3 · modules/stalker（角色/管道剥离与嵌套事务总账）" {
                    d1s_mod_central_ledger = component "唯一记账方活任务计分牌 (不当邮差)" "全站唯一中心球权总账（只亮灯记账不当邮差）：消除人/管道范畴混淆，权威维护 4 类责任角色、execution_stage 管道状态与 parent_item_id 父子嵌套并发事务树。" "角色/管道双列分离 · parent_item_id 并发树" "Database,Implemented,DevFace"
                    d1s_mod_deadline_referee = component "@nexus/timers 死线巡检与违约裁判" "接入拓扑客观接球 SLA 时限定时巡检活任务死线：dt≤0 同事务翻 expired，经 breach_kind 精确区分立约前未接单超时 (unaccepted_timeout) 与立约后跳票违约 (pledge_breach)。" "unaccepted_timeout vs pledge_breach 违约二分" "Implemented,DevFace"
                }
                group "列4 · 人类可追溯雷达与马尔可夫实证预测" {
                    d1s_out_human_radar = component "① 人接球：「待我接球」三秒可追溯雷达" "位于界面二 /dev 开发者工作台的追溯雷达：清晰分离责任球在哪个角色手 vs 沙盒管道执行阶段，直观展示 parent_item_id 父子挂起树与剩余死线。" "/dev 开发者工作台 /stalker · 角色/管道/子单树" "Implemented"
                    d1s_out_cybernetics_dispatch = component "② 机器接球：modules/cybernetics 听哨派单" "控制芯核听取球权信号与区分 breach_kind 的 overdue 吹哨事件，过冷却窗/跳数/在途单飞三道熔断后调用队列派发执行或升级催办。" "听哨过三道熔断 → 调 modules/queue 派单" "Implemented,DevFace"
                    d1s_out_literature_markov = component "③ 记忆与预测：文献馆归卷 & 马尔可夫预测" "文献馆归卷存史：基于不变的 8×8 N=(I-Q)⁻¹ 预测期望结案步数 t=N·1 与两类违约率 B=NR，并联动 origin_intent→intent_genre 5×5 意图相变矩阵。" "N=(I-Q)⁻¹ 步数/违约二分 & 5×5 相变先验" "Database,Implemented,DevFace"
                }
            }

            // === E1: 八大典型业务、权限与治理事件流节点 (S1..S8) ===
            s1_flow_container = container "E1-1 工程管理员经 /dev 开发者工作台修改并发布软件" "典型行为 ①：工程管理员登录界面二 /dev 开发者工作台（品牌 nexus · 开发者，6 项纯研发菜单零管理轮询）改码、实时预览、过凭据安检并跨机七步发布至独立生产机" "Behavioral Event Flow" "InternalView" {
                group "操作角色" {
                    s1_project_admin = component "工程管理员 (开发者)" "拥有该工程开发权限的工程管理员，在 /dev 开发者工作台（品牌 nexus · 开发者，纯 dev 面根 / 直落，零平台管理轮询）对所辖工程执行修改、预览核验与版本发布。" "具体工程负责人 (如证书工程)" "Implemented,DevFace"
                }
                group "界面二 · 开发者工作台 (/dev · NEXUS_FACE_MODE=dev)" {
                    s1_devpage_sandbox = component "/dev 开发者工作台与 AI 会话沙盒" "界面二独立工作台壳层（工作台/待我接球/能力网关/文献馆/会话/回执 6 项）：自动挂载 mcp-gateway 工程能力，在沙盒完成改码验证并提交 6 键回执。" "apps/web (/dev) + sessions + mcp-gateway" "Implemented,DevFace"
                    s1_preview_git = component "服务端预览池 & Git 裸仓" "单飞拉起服务端实时预览核验界面与功能，确认无误后将变更提交合入工程 Git 裸仓。" "preview-relay + projects" "Implemented,DevFace"
                    s1_inspect_deploy = component "凭据安检闸 & 七步发布引擎" "先过 9 类敏感凭据同步安检闸；通过后按工程服务器绑定执行跨机七步发布（探活失败自动回退上一版）。" "inspection + modules/deploy" "Implemented,DevFace"
                }
                group "目标独立生产机 (prod)" {
                    s1_prod_target = component "独立生产机 (托管业务应用)" "目标独立生产业务服务器：原子切换发布目录、重启服务并通过健康检查，立即触发 data-map 发成即量。" "生产机 #1 或 #2 · /health 探活" "Implemented,ProdFace"
                }
                group "事件留痕与文献馆" {
                    s1_event_log = component "EventLog 事件日志" "按顺序记录回执、裸仓合入与 deploy.release.started / succeeded / failed 全链路事件。" "events 表 (同事务追加)" "Database,Implemented"
                    s1_literature_archive = component "文献馆 (事件文献库)" "消费发布与回执事件流，自动继承多业务域并提取 project/sandbox/release 锚点，锁定初始意图沉淀进「演进」案卷。" "business_domains[] × nx:// 锚点归卷" "Implemented"
                }
            }
            s2_flow_container = container "E1-2 系统管理员 / 工程管理员经服务器控制台控制工程访问权" "典型行为 ②：两级管理员从极简 /apps 门户经 _blank 新标签进入独立 /prod 服务器控制台（品牌 nexus · 服务器控制台，按角色零 403 裁剪）配置授权与业务域，联动门户与 auth_request 验票闸" "Behavioral Event Flow" "InternalView" {
                group "两级管理角色与普通用户" {
                    s2_system_admin = component "系统管理员 (全局治理)" "从 /apps 门户经侧栏 _blank 新标签打开独立服务器控制台（与门户彻底物理分离）：管控人员名册、OIDC 并号、全局用户组及任意工程访问权限。" "nexus · 服务器控制台 (3+4 项)" "Implemented,ProdFace"
                    s2_project_admin = component "工程管理员 (所辖工程)" "从 /apps 经 _blank 新标签或应用卡「入口设置」进入 /prod 服务器控制台（仅露生产管理台零 403），管理所辖工程访问白名单与五大业务域分组 category。" "服务器控制台 (按角色裁剪零 403)" "Implemented,ProdFace"
                    s2_regular_user = component "普通用户" "访问根路径 / 自动落 /apps 应用门户（全角色主导航严格固定 2 项 [应用大厅 / ?open=<id> 动态切换 ← 应用列表 + 我的意见]，零管理菜单污染）。" "浏览器 (/ → /apps · 品牌 nexus)" "Implemented,ProdFace"
                }
                group "界面三 · 服务器控制台 (/prod 权限治理)" {
                    s2_prod_acl_service = component "Prod 工程访问授权与业务域分组" "校验操作者权限范围（系统管理员管全局 / 工程管理员管本工程），原子更新用户组、可见绑定与门户业务域分组。" "identity + project_groups + portal" "Implemented,ProdFace"
                }
                group "界面一 · /apps 极简门户与边缘鉴权" {
                    s2_portal_auth_gate = component "/apps 极简门户 & auth_request 验票闸" "门户固定 2 项主导航零管理污染，仅展示 canSee 工程卡并在 ?open=<id> 舞台态激活 ← 应用列表退回；Nginx 子请求每次实时验票，未授权回 403。" "portal (?open=<id>) + GET /api/auth/check" "Implemented,ProdFace"
                    s2_target_prod_app = component "目标工程生产应用" "仅在 auth_request 验票通过后才收到反向代理转发的请求与可信身份头。" "X-Nexus-User / X-Nexus-Role" "Implemented,ProdFace"
                }
                group "权限审计与文献馆" {
                    s2_acl_archive = component "EventLog & 文献馆审计记录" "同事务记录谁在何时授予或收回了哪个工程的访问权，在文献馆自动归入「治理」意图题材审计链。" "权限与入口变更「治理」题材归卷" "Database,Implemented"
                }
            }
            s3_flow_container = container "E1-3 系统管理员 / 工程管理员经平台控制台控制开发与编辑权" "典型行为 ③：两级管理员经界面三「平台控制台」（品牌 nexus · 平台控制台，智能治理 ≤6 + 资源与身份 ≤7 按角色零 403 裁剪）协同赋权，把守 /dev 工作台、Git、预览发布与能力网关门禁" "Behavioral Event Flow" "InternalView" {
                group "两级管理角色与获赋权协作者" {
                    s3_system_admin = component "系统管理员 (全局治理)" "在独立平台控制台（智能治理 ≤6 + 资源与身份 ≤7，含 /ontology 企业本体与独立迁址 /system）管控全站任意工程开发权、服务器组、全局 Skill/MCP 目录与 Agent 组织拓扑。" "nexus · 平台控制台 (6+7 项含 /ontology 与 /system)" "Implemented,DevFace"
                    s3_project_admin = component "工程管理员 (所辖工程)" "在平台控制台（按 projectAdmin 零 403 裁剪仅露组织拓扑/企业本体/工程/服务器）赋予或收回本工程编辑权，并在 /dev 工作台装配本工程 Skill/MCP 与 nxgw_ 令牌。" "平台控制台 (/projects) + 工作台 (/mcp-gateway)" "Implemented,DevFace"
                    s3_collab_developer = component "获赋权用户 (协作编辑者)" "被授予某具体工程编辑权后，进入界面二 /dev 开发者工作台（品牌 nexus · 开发者，零平台管理轮询）修改该工程、开预览或推拉 Git。" "/dev 开发者工作台 / Git 访问令牌" "Implemented,DevFace"
                }
                group "界面三 · 平台控制台 (Dev 权限治理)" {
                    s3_dev_acl_registry = component "Dev 工程编辑权与服务器组授权" "校验操作者范围（系统管理员管全局与服务器组 / 工程管理员仅可赋权自己的工程），维护工程编辑协作者清单与服务器绑定范围。" "identity + projects (project_members 协作者表)" "Implemented,DevFace"
                }
                group "研发与发版门禁拦截" {
                    s3_dev_action_guard = component "研发操作门禁 (会话 / Git / 预览 / 发布)" "每次开 AI 会话沙盒、git receive-pack 推送、拉起预览、触发发布或读写工程能力网关前，强制核验两级工程权限；MCP 工具调用统一交控制芯核护栏裁决。" "sessions / git / preview / deploy / mcp-gateway 闸" "Implemented,DevFace"
                    s3_protected_project = component "目标工程沙盒、Git 裸仓与发版" "仅对系统管理员、该工程管理员及其赋权的本工程编辑者放行读写；未获权者越界访问一律回 403/404 拒绝。" "Sandbox / Git Bare / Preview" "Database,Implemented,DevFace"
                }
                group "权限审计与文献馆" {
                    s3_dev_acl_archive = component "EventLog & 文献馆审计归档" "同事务记录系统管理员或工程管理员在何时向谁赋予/收回了哪个工程的编辑权，在文献馆形成可检索治理链。" "开发编辑权与能力变更「治理」归卷" "Database,Implemented"
                }
            }
            s4_flow_container = container "E1-4 用户自建工程自动成为该工程管理员并获权" "典型行为 ④：用户在 /apps 门户「新建我的工程」或平台控制台 /projects 创建新工程，系统建裸仓、自动晋升为该工程管理员，直跳 /dev 切入开发者工作台壳层并解锁控制台跳板" "Behavioral Event Flow" "InternalView" {
                group "创建者" {
                    s4_creator_user = component "用户 (发起创建新工程)" "在 /apps 应用门户点击「新建我的工程」或在 /projects 创建；建成后自动导航至 /dev?project=<id> 丝滑切换为 nexus · 开发者工作台壳层。" "/apps 新建我的工程 → /dev?project=<id>" "Implemented"
                }
                group "建仓与自动赋权协调 (projects)" {
                    s4_project_create_svc = component "工程创建与 Git 裸仓初始化" "校验短名并发唯一性，写入 projects 表并在本地存储初始化对应的 <slug>.git 裸仓库。" "modules/projects (唯一短名校验)" "Implemented,DevFace"
                    s4_auto_owner_grant = component "自动晋升为『该工程管理员』" "自动将创建者绑定为该新工程的工程管理员（仅对该工程生效，不会越权获得其他工程或系统管理员权限）。" "ownerId = caller.id · 作用域隔离" "Implemented"
                }
                group "即时获得的本工程工作台与控制台权限" {
                    s4_granted_dev_rights = component "即时解锁 /dev 工作台与开发者控制台" "立即在 /dev 工作台改码发版、配能力网关，并在侧栏解锁 _blank 新标签「开发者控制台」（跳 /projects）查阅拓扑血缘与赋权协作者。" "/dev 改码 / 能力网关 + _blank 开发者控制台" "Implemented,DevFace"
                    s4_granted_prod_rights = component "即时解锁 _blank 服务器控制台 (/prod)" "门户侧栏自动解锁 _blank 新标签「服务器控制台」(/prod) 入口及应用卡「入口设置」，零 403 配置门户业务域分组与本工程用户访问权。" "所辖工程用户授权与业务域分组 (零 403)" "Implemented,ProdFace"
                }
                group "工程新建事件与文献馆" {
                    s4_create_archive = component "EventLog & 文献馆新建记录" "同事务发出工程创建与初始管理员绑定事件，在文献馆锁定 origin_intent=「创设」并挂接 nx://project/<id> 建立完整生命期档案。" "projects.project.created · origin_intent=创设" "Database,Implemented"
                }
            }
            s5_flow_container = container "E1-5 意见经 Prod 与 Dev 跨面流转并由系统管理员最终接收" "典型行为 ⑤：用户在 /apps 门户（保活意见抽屉与主导航固定第 2 项「我的意见」）或 /dev 工作台提意见；经 Prod ⇄ Dev 跨面流转汇聚至平台控制台 /feedback 由系统管理员分拣入队并完结回写" "Behavioral Event Flow" "InternalView" {
                group "提意见角色 (三类角色均可提交)" {
                    s5_all_submitters = component "普通用户 / 工程管理员 / 系统管理员" "三类角色均可在 /apps?open=<id> 保活原位意见抽屉、门户主导航固定第 2 项 /my-feedback「我的意见」或 /dev 工作台中提意见或回复追问。" "问题 / 建议 / 咨询 (60s 限频)" "Implemented"
                }
                group "界面一 · 应用门户意见端 (/apps · /my-feedback)" {
                    s5_prod_feedback = component "门户意见抽屉 & 我的意见 (/apps · /my-feedback)" "各独立生产机门户支持 <iframe /> 零卸载原位提意见、questioned「待我回应」置顶提醒条及公开时间线（剥离内部备注）。" "POST /api/v1/feedback · /replies" "Implemented,ProdFace"
                    s5_prod_dev_bridge = component "Prod ⇄ Dev 跨面协同桥 (face-bridge)" "已落地跨面协同桥：经退避发件箱与 HMAC+Nonce 防重放将各 Prod 机新意见与追问幂等汇聚至 Dev，并将公开结论回写源 Prod。" "modules/face-bridge · HMAC-SHA256 + Outbox" "Implemented"
                }
                group "界面三 · 平台控制台意见池与分拣 (/feedback)" {
                    s5_dev_feedback_pool = component "Dev 中枢意见池 (modules/feedback)" "全局唯一分拣池：汇总来自各 Prod 机流转及 Dev 直接提交的全部意见，同事务写 feedback.item.* 事件。" "5 态 12 转移状态机 · feedback_items" "Database,Implemented,DevFace"
                    s5_sys_admin_receiver = component "系统管理员 (平台控制台 /feedback 分拣)" "在独立平台控制台（/feedback，不在门户或工作台轮询角标）统一接收全网流转意见，裁决接受派单修复、向提交人追问、驳回或记内部备注。" "平台控制台 · 智能治理 → 意见" "Implemented,DevFace"
                }
                group "队列执行、回写闭环与文献馆" {
                    s5_queue_execution = component "任务队列派单与沙盒合入 (queue)" "系统管理员点『接受』后原子入队（写意见失败自动取消孤儿任务），派发 AI 会话修复并合入提交。" "enqueueInternal (feedback:<id>)" "Implemented,DevFace"
                    s5_settle_and_archive = component "完结跨面回写提问人 & 文献馆归档" "任务收场自动置意见为完结（附 mergeCommit）经 face-bridge 幂等回写源 Prod 提问人可见，全链事件归档文献馆。" "face-bridge 幂等回写 + 文献馆「纠偏」案卷" "Implemented"
                }
            }
            s6_flow_container = container "E1-6 事件经文献馆多业务域归卷、nx:// 对象穿透与 5×5 意图相变实证" "典型行为 ⑥：全站事件、8×8 言行轨迹与 R223 遥测脱敏入库，按「business_domains[] 多业务域 × nx://<type>/<id> 锚点 (E2O×O2O) × origin_intent→intent_genre 意图相变」归卷，输出 5×5 相变率与校准打标" "Behavioral Event Flow" "InternalView" {
                group "全平台事件与七类信轨迹源" {
                    s6_all_event_sources = component "业务模块 / Stalker 转移 / R223 遥测" "全平台业务模块同事务事件、Stalker 七类信状态转移与违约二分事件，以及 Kuma 监控桥与 R223 nx_lit_ Bearer 外部遥测。" "发布 / 权限 / 意见 / MCP / 拓扑 / 8×8 / R223" "Implemented"
                }
                group "唯一事件真相源" {
                    s6_event_log_table = component "EventLog 升序事件日志" "只追加不篡改的统一事件表：强校验 Zod 信封，同时作为文献馆案卷归并与 modules/ontology 延续体图谱物化的唯一真相源。" "events 表 · bigserial 游标" "Database,Implemented"
                }
                group "文献馆流水线 (脱敏闸 · 多业务域 · 双意图相变 · E2O)" {
                    s6_archive_info_gate = component "文献馆 · 信息闸与多业务域继承" "经升序游标 listAfter 消费新事件并承接 R223 入库，聚合跨部门多业务域标签数组 business_domains[]，递归校验正文与对象零敏感词泄漏。" "R223 鉴权 / 9 类凭据安检 / business_domains[]" "Implemented,DevFace"
                    s6_archive_correlator = component "文献馆 · 双意图列相变与 nx:// 多锚点归卷" "拆分锁定立项初始意图 origin_intent（永不覆写）与最高秩演化阶段 intent_genre 记录升格相变，挂接 nx://<type>/<id> 对象实现 E2O × O2O 双向穿透。" "origin_intent + intent_genre × nx:// 对象" "Implemented,DevFace"
                }
                group "分面检索、5×5 相变先验、O2O 穿透与校准打标" {
                    s6_archive_index_db = component "多业务域案卷、E2O 锚点与 5×5 相变矩阵库" "持久化 business_domains[] 多职能域归属、nx:// 对象锚点、origin_intent→intent_genre 5×5 实证相变样本、8×8 轨迹及校准锁与有效/误报标签。" "business_domains[] · 5×5 相变率 · 校准锁" "Database,Implemented"
                    s6_archive_search_ui = component "/facets 分面柜、5×5 相变先验与 E2O×O2O 穿透" "提供多业务域 /facets 分面、nx:// 对象与 ontology O2O 图谱双向穿透、5×5 意图相变概率（如正常演进转事故先验）与 N=(I-Q)⁻¹ 预测及校准打标。" "/dev 工作台 /literature · 5×5 相变 · N=(I-Q)⁻¹" "Implemented"
                    s6_archive_readers = component "两级管理员 (分面查阅 · 分类校准 · 反馈打标)" "在 /dev 工作台 /literature 查阅全站或所辖工程案卷：可原位校准 business_domains[] 与意图分类锁定防覆盖，并回标『有效处置 / 误报噪音』。" "查全站或本工程 · 校准多域/意图 · 回标有效/误报" "Implemented"
                }
            }
            s7_flow_container = container "E1-7 Kuma 每机探活、kuma-bridge 防抖合并与掉线自动排障流" "典型行为 ⑦：tools/kuma-bridge.ts 连续 2 次失败防抖、整机 ≥3 服务掉线合并为 1 卷防刷屏、恢复记时长自动结案；单服务掉线过 30m 熔断自动派 Dev OpenHands 沙盒修码，Stalker 将发版球切给工程管理员预览合入发布" "Behavioral Event Flow" "InternalView" {
                group "各 Prod 生产机本机闭环 (每机 :8290)" {
                    s7_prod_hosted_apps = component "本机托管业务应用 & 平台服务" "运行在某台 Prod 生产机本机的各工程线上业务应用与网关，暴露轻量健康探活端点。" "各工程线上进程 · HTTP /health" "Implemented,ProdFace"
                    s7_local_kuma_sensor = component "本机无头 Kuma 传感器 (:8290)" "每台服务器在 127.0.0.1:8290 独立运行无头 Kuma 传感器，本机回环探活，不依赖外网或跨机隧道。" "uptime-kuma.service (每机一份)" "Implemented"
                    s7_prod_uptime_panel = component "服务器控制台 (/prod) 状态缓存与存活面板" "本机独立服务器控制台 (/prod) 经 127.0.0.1:8290 零隧道只读拉取状态快照；哪怕跨网断线，本机控制台面板仍照常显示灯号。" "dr-extension (TTL 缓存 + 陈旧兜底)" "Implemented,ProdFace"
                }
                group "驻 Dev 机 · tools/kuma-bridge.ts" {
                    s7_dev_kuma_bridge = component "tools/kuma-bridge.ts 多机监控桥" "驻 Dev 机拉取各台 Kuma：连续 2 次失败防抖滤瞬断，整机 ≥3 服务掉线合并为 1 卷防刷屏，恢复绿灯记宕机时长自动结案。" "2 次失败防抖 · 整机 ≥3 掉线并 1 卷 · 恢复记时长" "Implemented,DevFace"
                }
                group "驻 Dev 机 · 文献馆、芯核自动派沙盒与 Stalker" {
                    s7_r223_archive = component "R223 遥测入库 & 文献馆自动归卷结案" "接收单服务掉线、整机 ≥3 掉线合并卷与恢复事件入 EventLog，文献馆归入「应急」意图案卷并在恢复绿灯时记时长结案。" "POST /api/event (nx_lit_) → modules/literature" "Database,Implemented,DevFace"
                    s7_core_triage = component "控制芯核过 30m 熔断自动派沙盒" "单服务掉线过 30m 冷却熔断后，免人工审批自动派入队列唤醒 Dev OpenHands 沙盒排障修码（整机 ≥3 掉线卷直报系统管理员）。" "modules/cybernetics → Dev OpenHands 沙盒" "Implemented,DevFace"
                    s7_stalker_handoff = component "沙盒修码回执 & Stalker 切发版球" "OpenHands 沙盒完成排障修码提交 6 键回执后，Stalker 自动将发版球（ball_kind=project_admin）切给所辖工程管理员预览合入发布。" "6 键回执 → modules/stalker 切球挂死线" "Implemented,DevFace"
                }
                group "两级管理员接球发版与恢复结案" {
                    s7_system_admin_host = component "系统管理员 (平台控制台处置整机 ≥3 掉线卷)" "在平台控制台接收整机 ≥3 服务同时掉线合并成的 1 卷告警排查主机网络（严禁机器盲目远端重启失联主机），恢复后记时长自动结案。" "平台控制台 /cybernetics · 整机 ≥3 掉线并 1 卷" "Implemented"
                    s7_project_admin_release = component "工程管理员 (/dev 工作台待我接球预览发布)" "在界面二 /dev 开发者工作台『待我接球』接过沙盒修码提案，拉起实时预览、合入裸仓并触发七步发布；Kuma 恢复绿灯记时长自动宣告办结。" "/dev 工作台 /stalker → 预览合入 → 七步发布" "Implemented"
                }
            }
            s8_flow_container = container "E1-8 控制芯核去官僚化自动排障与跨面路由治理闭环" "典型行为 ⑧（全套唯一的控制芯核与统一护栏治理流）：常规故障过三道熔断自动派单执行（去官僚化）；MCP 工具调用由芯核统一裁决（allow / deny 硬拦截 / require_approval），改 Prod ai-gateway 路由表与高危写停靠 /cybernetics 待确认单" "Behavioral Event Flow" "InternalView" {
                group "全平台运行信号源 (Prod / Dev / Stalker)" {
                    s8_prod_signals = component "多机 Prod 信号 (Kuma 告警 / 网关健康)" "来自各台生产机的 Kuma 掉线告警、Prod ai-gateway 上游模型健康异动信号，以及经 face-bridge 跨面汇入的用户意见。" "kuma-bridge (R223) · ai-gateway · face-bridge" "Implemented,ProdFace"
                    s8_dev_runtime_signals = component "Dev 信号 (Stalker 违约二分 / 安检 / 回执)" "来自开发面的 Stalker 死线超期违约二分吹哨事件、mcp-gateway 工具调用护栏问询请求（携带客观 mutability 标签）、安全安检告警、发版探活失败及 OpenHands 沙盒 6 键回执。" "stalker.item.overdue · inspection · receipts" "Implemented,DevFace"
                }
                group "控制芯核感知、三道熔断与双轨分流" {
                    s8_eventlog_case_ledger = component "EventLog 游标 & 文献馆因果案卷" "全平台事件唯一真相源：文献馆按主机/工程/nx:// 多锚点自动归并案卷，提供 /why 全链溯源、5×5 相变风险与有效/误报反馈参考。" "listAfter 游标 · /why 溯源 & 5×5 相变先验" "Database,Implemented,DevFace"
                    s8_rules_triage_engine = component "去官僚化规则引擎 & 三道防循环熔断" "全系统唯一护栏与分诊规则引擎：先过三道防循环熔断，常规故障免审自动派单；对工具调用综合客观 mutability 与相变风险统一裁决 allow / deny 硬拦截 / require_approval（与改 Prod 路由表同停靠 cybernetics_approvals）。" "指纹冷却窗 · 跳数 hop≤3 · 同卷在途单飞" "Implemented,DevFace"
                }
                group "界面三 · 平台控制台去官僚化双轨 (/cybernetics)" {
                    s8_system_admin_governor = component "系统管理员 (平台控制台 /cybernetics)" "在独立平台控制台（不在门户或工作台轮询角标）配置统一护栏规则与熔断阈值，日常零官僚审批打扰，仅对跨面路由变更与 require_approval 高危写待确认单查 /why 批准放行。" "nexus · 平台控制台 · 智能治理 → 控制芯核" "Implemented,DevFace"
                    s8_route_confirm_card = component "待确认单 (改 Prod 路由表 / 高危写必审)" "全套唯一需人工确认的芯核停靠单（cybernetics_approvals）：当拟修改 Prod ai-gateway 模型路由表或芯核对 critical_write 工具裁决 require_approval 时停靠系统管理员审批。" "两阶段原子抢占 · 记真实确认人 actorId" "Implemented,DevFace"
                    s8_direct_auto_dispatch = component "常规故障免审直派 (队列 & OpenHands 沙盒)" "去官僚化自动快车道：服务掉线、超期催办与常规排障过三道熔断后直接自动派单入队列、唤醒常驻 OpenHands 沙盒执行。" "queue.enqueueInternal → Dev OpenHands 沙盒" "Implemented,DevFace"
                }
                group "face-bridge 跨面下发 Prod 与文献馆归档" {
                    s8_receipt_settlement = component "文献馆归档核销 & 现实反馈复盘" "Prod 路由切换生效回执与沙盒排障回执回写 EventLog 自动归档文献馆，沉淀完整治理因果链供现实反馈打标复盘。" "跨面回执与沙盒回执归档 · 有效/误报打标" "Database,Implemented,DevFace"
                    s8_face_bridge_ai_gateway = component "face-bridge 跨面签名下发 Prod 路由表" "系统管理员批准待确认单后，复用已落地 face-bridge 跨面 HMAC+Nonce 签名通道下发目标 Prod，更新 ai-gateway 模型路由表。" "face-bridge HMAC-SHA256 → Prod ai-gateway" "Implemented,ProdFace"
                    s8_openhands_stalker_ball = component "Dev 沙盒排障回执 & Stalker 切球" "常驻 OpenHands 沙盒完成排障修码并提交 6 键回执；涉改码发版时由 Stalker 把球权切给工程管理员预览发布。" "6 键回执落库 → Stalker 移交预览发版球" "Implemented,DevFace"
                }
            }
        }

        // L1 系统上下文关系
        project_admin -> nexus_platform "研发 / Git / 预览 / 发布" "HTTPS / SSE / Git Smart HTTP" "SyncFlow"
        regular_user -> nexus_platform "使用托管应用与提交意见" "HTTPS / Cookie Session" "SyncFlow"
        system_admin -> nexus_platform "运维治理与人工审批闸门" "HTTPS / Admin 权限域" "SyncFlow"
        enterprise_oidc -> nexus_platform "OIDC 授权回调与身份校验" "OIDC / OAuth 2.0 PKCE" "ExternalFlow"
        uptime_kuma -> nexus_platform "监控桥推送宕机告警 (R223)" "HTTPS POST /api/event · Bearer" "ExternalFlow"
        nexus_platform -> uptime_kuma "只读拉取状态页 TTL 缓存" "HTTPS GET Status Page (绕代理)" "ExternalFlow"
        external_event_sources -> nexus_platform "外部机器事件入库 (R223)" "HTTPS Bearer (nx_lit_ / nxgw_)" "ExternalFlow"
        nexus_platform -> hosted_app_servers "七步发布、热备与工单" "SSH / SFTP / HTTP" "ExternalFlow"
        nexus_platform -> cloud_object_storage "手动推云容灾备份副本" "HTTPS / COS Auth v5" "ExternalFlow"
        nexus_platform -> upstream_ai_models "模型中继、推理与分诊" "HTTPS / SSE (绕代理)" "ExternalFlow"

        // L2 容器交互关系
        regular_user -> web_spa "使用大厅应用与提意见" "HTTPS Browser" "SyncFlow"
        system_admin -> web_spa "双面权限治理 / 接收意见" "HTTPS Browser" "SyncFlow"
        project_admin -> web_spa "devpage 改码发版 & 工程授权" "HTTPS Browser" "SyncFlow"
        project_admin -> edge_nginx "Git CLI 推拉 (/git/*)" "Git Smart HTTP" "SyncFlow"
        web_spa -> edge_nginx "同源 HTTPS / API / SSE / WS" "Same-Origin Cookie" "ContractFlow"
        enterprise_oidc -> edge_nginx "OIDC 授权码回调" "GET /api/auth/oidc/callback" "ExternalFlow"
        external_event_sources -> edge_nginx "POST /api/event & MCP RPC" "HTTPS Bearer (nx_lit_ / nxgw_)" "ExternalFlow"
        edge_nginx -> hosted_apps_runtime "auth_request 鉴权反代托管应用" "HTTP Reverse Proxy (X-Nexus-User/Role)" "SyncFlow"
        edge_nginx -> prod_api_server "分流生产治理 (/api 鉴权与业务)" "HTTP / Cookie" "SyncFlow"
        edge_nginx -> dev_api_server "分流研发面 (/dev · /git · MCP)" "HTTP / SSE / WS / JSON-RPC" "SyncFlow"
        prod_api_server -> prod_db_storage "生产事务 / EventLog / 0600 快照" "Drizzle SQL / Async fs" "SyncFlow"
        dev_api_server -> preview_runtime "起停预览沙盒 · 挂载 Skill/MCP" "127.0.0.1 / OpenHands" "SyncFlow"
        dev_api_server -> dev_db_storage "开发库事务与 Git 裸仓读写" "Drizzle SQL / git" "SyncFlow"
        prod_api_server -> hosted_apps_runtime "定时热备拉取 / 数据测量 / 工单" "SSH / SFTP / HTTP" "SyncFlow"
        hosted_apps_runtime -> prod_api_server "回调 AI 网关与数据工单" "Bearer / Cookie" "SyncFlow"
        uptime_kuma_runtime -> hosted_apps_runtime "主动探测托管应用存活" "HTTP / TCP Health Probe" "SyncFlow"
        prod_api_server -> uptime_kuma_runtime "只读拉取状态页 TTL 缓存" "HTTP GET Status Page" "SyncFlow"
        uptime_kuma_runtime -> dev_api_server "告警桥推送宕机事件 (R223)" "POST /api/event · Bearer" "EventFlow"
        dev_api_server -> hosted_apps_runtime "七步发布投产与健康探活" "SSH / SFTP / Health Probe" "SyncFlow"
        prod_api_server -> cloud_object_storage "手动分片推云容灾备份" "HTTPS / COS Auth v5" "ExternalFlow"
        prod_api_server -> upstream_ai_models "AI 网关模型中继" "HTTPS SSE (绕代理)" "ExternalFlow"
        dev_api_server -> upstream_ai_models "AI 会话推理 / 安检 / 分诊" "HTTPS SSE (绕代理)" "ExternalFlow"

        // L3 模块依赖与事件流
        apps_web -> pkg_api_client "类型安全 API 调用" "OpenAPI Client" "ContractFlow"
        apps_web -> pkg_ui_kit "ADR 0004 组件与令牌" "UI Kit" "ContractFlow"
        pkg_api_client -> apps_api "OpenAPI 3.1 契约生成" "HTTP / JSON / SSE" "ContractFlow"
        apps_api -> pkg_http_kit "挂载访问闸与路由绑定" "Hono Middleware" "SyncFlow"
        apps_api -> pkg_db "注入 Db 实例与迁移" "Drizzle / PG" "SyncFlow"
        apps_api -> pkg_timers "注入真定时器与优雅停机" "Timers" "SyncFlow"
        pkg_http_kit -> pkg_contracts "共享错误与 Zod 类型" "TypeScript" "SyncFlow"
        mod_event_log -> pkg_db "events 表落库" "Drizzle SQL" "SyncFlow"
        mod_event_log -> pkg_contracts "事件名与信封校验" "Zod" "SyncFlow"
        pkg_config -> apps_api "架构闸与 TS7 类型守卫" "depcruise / L0-L2" "ContractFlow"
        mod_identity -> mod_projects "resolveAppAccess (auth_request)" "组合根闭包" "SyncFlow"
        mod_projects -> mod_identity "groupExists + aclQueries 协作者门禁" "只读出口" "SyncFlow"
        mod_projects -> mod_sessions "删工程前查活跃会话" "deletionChecks" "SyncFlow"
        mod_projects -> mod_deploy "删工程前查在途发布" "deletionChecks" "SyncFlow"
        mod_projects -> mod_queue "删工程前查排队任务" "deletionChecks" "SyncFlow"
        mod_sessions -> mod_projects "canSee / canEdit / repoPath" "只读出口" "SyncFlow"
        mod_sessions -> mod_inspection "消息同步安检与事后问" "inspect / review" "SyncFlow"
        mod_sessions -> mod_deploy "onMerged 唤醒自动发布" "组合根回调" "SyncFlow"
        mod_sessions -> mod_mcp_gateway "创建/唤醒双路径挂载工程 Skill & MCP" "resolveOpenhandsCapabilities" "SyncFlow"
        mod_inspection -> mod_sessions "appendSystemEntry 追加告警" "组合根闭包" "SyncFlow"
        mod_queue -> mod_sessions "拉起会话 / 发话 / 查态" "单向出口" "SyncFlow"
        mod_queue -> mod_projects "canEdit 工程研发权限" "只读出口" "SyncFlow"
        mod_queue -> mod_inspection "入队文本同步安检" "inspect" "SyncFlow"
        mod_queue -> mod_feedback "onSettled 任务收场写回" "组合根回调" "SyncFlow"
        mod_feedback -> mod_queue "enqueueInternal 接受入队" "QueuePort" "SyncFlow"
        mod_feedback -> mod_projects "canSee / slugOf" "只读出口" "SyncFlow"
        mod_app_tasks -> mod_queue "enqueueInternal 应用投递" "QueuePort" "SyncFlow"
        mod_app_tasks -> mod_projects "slugOf 校验工程存在" "只读出口" "SyncFlow"
        mod_batch_dispatch -> mod_queue "enqueueInternal 逐项入队" "QueuePort" "SyncFlow"
        mod_batch_dispatch -> mod_projects "canSee 逐工程鉴权" "只读出口" "SyncFlow"
        mod_servers -> mod_identity "groupExists 校验授权组" "只读出口" "SyncFlow"
        mod_deploy -> mod_servers "SSH 执行器与连接信息" "Executor" "SyncFlow"
        mod_deploy -> mod_projects "canEdit / 裸仓只读检出" "GitRunner" "SyncFlow"
        mod_deploy -> mod_data_jobs "预检查在跑数据工单数" "runningCount" "SyncFlow"
        mod_deploy -> mod_data_map "onReleaseSucceeded 发成即量" "组合根回调" "SyncFlow"
        mod_project_docs -> mod_projects "canEdit 文档权限校验" "只读出口" "SyncFlow"
        mod_backup -> mod_deploy "listAllBindings 发现绑定" "只读出口" "SyncFlow"
        mod_backup -> mod_servers "SSH 远端数据热备拉取" "Executor" "SyncFlow"
        mod_backup -> mod_projects "slugOf / 读数据声明" "只读出口" "SyncFlow"
        mod_data_map -> mod_deploy "listBindings / 权威库推导" "只读出口" "SyncFlow"
        mod_data_map -> mod_servers "落点测量与完整性审计" "Executor" "SyncFlow"
        mod_data_map -> mod_projects "visibleProjects / 数据声明" "只读出口" "SyncFlow"
        mod_data_map -> mod_backup "backupSummaryOf 备份摘要" "BackupSource 槽位" "SyncFlow"
        mod_data_jobs -> mod_deploy "deployedTargetOf 定位目标" "只读出口" "SyncFlow"
        mod_data_jobs -> mod_servers "SSH 派工与文件交接" "Executor" "SyncFlow"
        mod_data_jobs -> mod_projects "canSee / bySlug / list" "只读出口" "SyncFlow"
        mod_portal -> mod_projects "工程清单与工程级访问可见性" "只读出口" "SyncFlow"
        mod_portal -> mod_deploy "上线绑定与目标状态" "只读出口" "SyncFlow"
        mod_portal -> mod_servers "factsOf 只读服务器信息" "只读出口" "SyncFlow"
        mod_face_bridge -> mod_identity "无口令名单物化与 60s 单点换票建会话" "IdentityBridgePort" "SyncFlow"
        mod_face_bridge -> mod_feedback "跨面意见幂等汇聚与公开结论回写" "FeedbackBridgePort" "SyncFlow"
        mod_face_bridge -> mod_projects "bySlug 解析源工程短名" "只读出口" "SyncFlow"
        mod_face_bridge -> pkg_timers "退避发件箱投递与过期票据/Nonce 清扫" "@nexus/timers" "SyncFlow"
        mod_face_bridge -> mod_ai_gateway "跨面网关健康遥测快照与 M2M upsertRoute" "FaceBridgeAiGatewayPort" "SyncFlow"
        mod_preview_relay -> mod_projects "canSee / bySlug / FK CASCADE" "只读出口 + 外键" "SyncFlow"
        mod_preview_relay -> mod_sessions "归档解包与沙盒只读快照" "sandboxSnapshot" "SyncFlow"
        mod_dr_extension -> mod_backup "listLatestRetainedArtifacts (排除 registry)" "只读出口" "SyncFlow"
        mod_dr_extension -> mod_servers "executor.download 流式拉取产物" "SSH Download" "SyncFlow"
        mod_mcp_gateway -> mod_projects "canEdit / isProjectAdmin 两级门禁与 FK CASCADE" "只读出口 + 外键" "SyncFlow"
        mod_mcp_gateway -> mod_inspection "SKILL.md 入库与 tools/call 双向 9 类凭据安检/脱敏" "inspect (in / out)" "SyncFlow"
        mod_agent_topology -> pkg_stalker "applyStalkerSteps 8×8 言行方向切片与 hop≤3 校验" "@nexus/stalker" "SyncFlow"
        mod_agent_topology -> mod_projects "自动物化在册工程叶子与两级管理员血缘门禁" "ProjectsPort" "SyncFlow"
        mod_agent_topology -> mod_portal "listAdminApps 聚合工程门户五大业务域 category" "PortalPort" "SyncFlow"
        mod_agent_topology -> mod_queue "在途任务计数与受控派单 enqueueInternal" "QueuePort" "SyncFlow"
        mod_agent_topology -> mod_stalker "listItems 聚合在途追溯计数 & 客观接球 SLA 死线声明" "StalkerPort" "SyncFlow"
        mod_agent_topology -> mod_inspection "职能节点宪章 charterPrompt 凭据同步安检" "inspect" "SyncFlow"
        mod_system -> mod_event_log "system.started 启动登记" "EventLog.emit" "EventFlow"
        mod_sessions -> mod_event_log "sessions.receipt.recorded / session.*" "EventLog.emit" "EventFlow"
        mod_queue -> mod_event_log "queue.task.enqueued / done" "EventLog.emit" "EventFlow"
        mod_deploy -> mod_event_log "deploy.release.* / binding.down" "EventLog.emit" "EventFlow"
        mod_ai_gateway -> mod_event_log "ai-gateway.health.changed / route.*" "EventLog.emit" "EventFlow"
        mod_backup -> mod_event_log "backup.run.succeeded / partial" "EventLog.emit" "EventFlow"
        mod_feedback -> mod_event_log "feedback.item.created / accepted" "EventLog.emit" "EventFlow"
        mod_inspection -> mod_event_log "inspection.model.flagged (写+读)" "EventLog emit/list" "EventFlow"
        mod_data_jobs -> mod_event_log "data-jobs.job.queued / succeeded" "EventLog.emit" "EventFlow"
        mod_preview_relay -> mod_event_log "preview-relay.instance.*" "EventLog.emit" "EventFlow"
        mod_dr_extension -> mod_event_log "dr-extension.run.* + 读 backup.run.*" "EventLog emit/list" "EventFlow"
        mod_face_bridge -> mod_event_log "face-bridge.outbox.failed / gateway.*" "EventLog.emit" "EventFlow"
        mod_mcp_gateway -> mod_event_log "mcp-gateway.{token,rpc,catalog,project}.* 审计入卷" "EventLog.emit" "EventFlow"
        mod_agent_topology -> mod_event_log "agent-topology.{node,edge,task}.* 同卷归档" "EventLog.emit" "EventFlow"
        mod_stalker -> pkg_stalker "8×8 守卫矩阵、父子事务树与违约二分纯函数" "STALKER_TRANSITION_MATRIX" "SyncFlow"
        mod_stalker -> mod_projects "canEdit / isProjectAdmin 工程可见性范围" "只读出口" "SyncFlow"
        mod_stalker -> mod_event_log "升序游标记账 & 发 stalker.item.{stepped,overdue}" "EventLog Cursor + emit" "EventFlow"
        mod_stalker -> pkg_timers "未结活任务死线定时巡检 (dt≤0)" "@nexus/timers" "SyncFlow"
        mod_literature -> mod_event_log "R223 遥测入库 & 升序游标归卷 OCEL 轨迹" "EventLog emit + listAfter" "EventFlow"
        mod_literature -> mod_inspection "R223 入库、锚点对象与分类校准 9 类凭据安检" "Sync Guard" "SyncFlow"
        mod_literature -> mod_projects "canEdit / isProjectAdmin / bySlug 可见范围" "只读出口" "SyncFlow"
        mod_literature -> mod_portal "事务外只读继承工程门户业务域 category" "createPortalRepo" "SyncFlow"
        mod_cybernetics -> mod_queue "过三道熔断自动派单排障 enqueueInternal / taskFactsOf" "CyberneticsQueuePort" "SyncFlow"
        mod_cybernetics -> mod_projects "bySlug 解析监控告警关联工程" "只读出口" "SyncFlow"
        mod_cybernetics -> mod_inspection "规则与排障指令凭据同步安检" "inspect" "SyncFlow"
        mod_cybernetics -> mod_face_bridge "批准确认单后经跨面桥 HMAC 签名下发目标 Prod" "CyberneticsGatewayPort" "SyncFlow"
        mod_cybernetics -> mod_ai_gateway "更新本机或跨面 Prod ai-gateway 模型路由表" "face-bridge → upsertRoute" "SyncFlow"
        mod_cybernetics -> mod_event_log "游标订阅告警信号 & 记录熔断/派单/统一护栏裁决事件" "EventLog Cursor + emit" "EventFlow"
        mod_ontology -> pkg_ontology "复用 nx://<type>/<id> URI 解析校验、O2O 谓词与客观特征契约" "@nexus/ontology" "SyncFlow"
        mod_ontology -> mod_event_log "升序游标实时物化 ontology_objects & ontology_edges 客观事实图谱" "EventLog Cursor" "EventFlow"
        mod_stalker -> pkg_ontology "规范任务关联的 nx://<type>/<id> 目标对象身份 URI" "@nexus/ontology" "SyncFlow"
        mod_literature -> pkg_ontology "nx://<type>/<id> 规范对象锚点 URI 解析与校验" "@nexus/ontology" "SyncFlow"
        mod_literature -> mod_ontology "E2O 案卷锚点与 nx:// 延续体对象 O2O 图谱双向穿透" "OntologyReadPort" "SyncFlow"
        mod_mcp_gateway -> pkg_ontology "登记工具纯客观物理特征标签 mutability 与 targetObjectTypes" "@nexus/ontology" "SyncFlow"
        mod_mcp_gateway -> mod_cybernetics "tools/call 转发前请求全站统一护栏裁决 (allow / deny / require_approval)" "组合根闭包 evaluateToolGuardrail" "SyncFlow"
        mod_cybernetics -> pkg_ontology "读取客观动作可变性 mutability 与 nx://<type>/<id> 事实标签类型" "@nexus/ontology" "SyncFlow"
        mod_cybernetics -> mod_ontology "只读查询 ontology 目标对象客观状态与 O2O 依赖事实上下文" "OntologyReadPort" "SyncFlow"
        mod_cybernetics -> mod_literature "读取 origin_intent→intent_genre 5×5 实证相变风险先验" "LiteratureReadPort" "SyncFlow"
        mod_hall -> pkg_http_kit "极简模块骨架占位路由声明 (GET /hall/status)" "@nexus/http-kit" "PlannedFlow"

        // O1 纯粹客观本体与控制芯核统一护栏四层协同关系
        o1_sem_event_log -> o1_sem_mod_ontology "游标物化延续体节点与 O2O 关系边" "listAfter → ontology_objects/edges" "EventFlow"
        o1_sem_mod_ontology -> o1_sem_pkg_ontology "校验 nx://<type>/<id> 与 O2O 谓词" "@nexus/ontology (纯客观 Is)" "SyncFlow"
        o1_sem_event_log -> o1_coord_mod_stalker "游标投射言行步进与球权记账" "EventLog Cursor" "EventFlow"
        o1_coord_mod_stalker -> o1_sem_pkg_ontology "关联目标 nx://<type>/<id> 身份契约" "@nexus/ontology" "SyncFlow"
        o1_coord_mod_stalker -> o1_coord_pkg_stalker "父子挂起 awaiting_child & 违约二分" "parent_item_id · breach_kind" "SyncFlow"
        o1_sem_event_log -> o1_epi_literature_cases "全站事件与 R223 遥测升序归卷" "EventLog listAfter" "EventFlow"
        o1_epi_literature_cases -> o1_sem_mod_ontology "E2O × O2O 双向穿透 nx:// 对象图谱" "OntologyReadPort" "SyncFlow"
        o1_coord_mod_stalker -> o1_epi_literature_cases "8×8 言行轨迹与违约二分样本入卷" "stalker.item.{stepped,overdue}" "EventFlow"
        o1_coord_pkg_stalker -> o1_epi_phase_matrix "N=(I-Q)⁻¹ 预测与违约率实证联动" "吸收马尔可夫 × 相变统计" "SyncFlow"
        o1_epi_literature_cases -> o1_epi_phase_matrix "锁定 origin_intent 追踪升格相变" "5×5 实证意图相变率" "SyncFlow"
        o1_coord_mod_stalker -> o1_ctrl_cybernetics "超期违约二分吹哨触发闭环派单纠偏" "stalker.item.overdue → 三道熔断派单" "EventFlow"
        o1_ctrl_mcp_gateway -> o1_ctrl_cybernetics "tools/call 转发前问询统一护栏裁决" "组合根闭包 evaluateToolGuardrail" "SyncFlow"
        o1_ctrl_agent_topology -> o1_coord_mod_stalker "角色指派与客观接球 SLA 喂入死线" "response_sla_seconds → Stalker dt" "SyncFlow"
        o1_ctrl_mcp_gateway -> o1_epi_literature_cases "工具调用与护栏阻断审计归入案卷" "mcp-gateway.rpc.* → 文献馆" "EventFlow"
        o1_ctrl_cybernetics -> o1_epi_phase_matrix "读取 5×5 实证意图相变风险先验" "LiteratureReadPort" "SyncFlow"
        o1_ctrl_cybernetics -> o1_sem_mod_ontology "综合 ontology 客观事实标签与对象状态裁决" "客观 mutability + nx:// URI → allow/deny/必审" "SyncFlow"

        // D1-1 七类信三维行为语法与 8x8 状态转移矩阵关系
        d1_state_opinion -> d1_state_query "向来源提问澄清 (禁 Op→Op 对喷)" "A[Op,Qu]=1 · A[Op,Op]=0" "SyncFlow"
        d1_state_query -> d1_state_opinion "观点答复意见 (反问 Qu↺Qu 限 k≤2)" "A[Qu,Op]=1 · k≤2" "SyncFlow"
        d1_state_opinion -> d1_state_request "越权诉求：带方案向上级请示 (↑)" "A[Op,Rq]=1" "SyncFlow"
        d1_state_opinion -> d1_state_directive "接纳诉求：拆解下达指令 (或平级承诺/汇报)" "A[Op,Dr|Pl|Rp]=1" "SyncFlow"
        d1_state_query -> d1_state_request "满 2 次追问仍不明：强制升格请示" "k=2 → A[Qu,Rq]=1" "SyncFlow"
        d1_state_request -> d1_state_query "上级向下追问求证细节 (守卫 k≤2)" "A[Rq,Qu]=1 · k≤2" "SyncFlow"
        d1_state_directive -> d1_state_query "对指令存疑 (或派生子提问单) 提问澄清" "A[Dr|Pl|Rp,Qu]=1 · parent_item_id" "SyncFlow"
        d1_state_request -> d1_state_directive "上级批准下达指令 (禁 Rq→Pl 擅自立约)" "A[Rq,Dr]=1 · A[Rq,Pl]=0" "SyncFlow"
        d1_state_directive -> d1_state_request "异议请示改令 (逐级请示 Rq↺Rq 限 h≤H)" "A[Dr,Rq]=1 · h≤H" "SyncFlow"
        d1_state_pledge -> d1_state_request "请示延期 / 派生子单 (挂 awaiting_child)" "A[Pl,Rq]=1 · parent_item_id 不耗父 hop" "SyncFlow"
        d1_state_directive -> d1_state_pledge "下级接令立约：承诺并强制挂死线 dt" "A[Dr,Pl]=1 · dt>0" "SyncFlow"
        d1_state_pledge -> d1_state_directive "分形同构拆解：向下级派发子指令 (↓)" "A[Pl,Dr]=1 · Dr↺Dr" "SyncFlow"
        d1_state_report -> d1_state_request "汇报暴露新风险：升格请示上级裁决" "A[Rp,Rq]=1" "SyncFlow"
        d1_state_directive -> d1_state_report "短任务免拆解一步直接交付汇报" "A[Dr,Rp]=1" "SyncFlow"
        d1_state_report -> d1_state_directive "核验未过打回：发返工指令 (h≤H 熔断)" "A[Rp,Dr]=1 · h≤H" "SyncFlow"
        d1_state_pledge -> d1_state_report "按期交付客观事实 (禁 Pl→Dc 自判完结)" "A[Pl,Rp]=1 · A[Pl,Dc]=0" "SyncFlow"
        d1_state_opinion -> d1_state_declare "权威向下切片 A(↓) 直接宣告接纳或驳回" "A(↓)[Op,Dc]=1" "SyncFlow"
        d1_state_request -> d1_state_declare "上级否决请示或撤回指令 → 宣告终止 (A↓)" "A(↓)[Rq|Dr,Dc]=1" "SyncFlow"
        d1_state_query -> d1_state_report "求证得实：直接交付客观事实汇报 (↔)" "A[Qu,Rp]=1" "SyncFlow"
        d1_state_report -> d1_state_declare "权威切片 A(↓) 或机械闸核验通过 → 宣告" "A(↓)[Rp,Dc]=1 · 永久封存" "SyncFlow"
        d1_state_pledge -> d1_state_expired "立约后 dt≤0：记 pledge_breach 跳票" "Clock(dt≤0) → Ex (pledge_breach)" "EventFlow"
        d1_state_report -> d1_state_expired "立约前 dt≤0：记 unaccepted_timeout" "dt≤0 → Ex (unaccepted_timeout)" "EventFlow"
        d1_state_expired -> d1_state_declare "固化 breach_kind 后：上级救援或宣告收口" "breach_kind 固化 → A(↓) 收口" "SyncFlow"

        // D1-2 Stalker 中心监控、A2A 分层与马尔可夫追溯关系
        d1s_source_a2a_agents -> d1s_pkg_matrix_gate "A2A 任务态投射为七类信事件" "A2A → 七类信投射" "SyncFlow"
        d1s_pkg_matrix_gate -> d1s_source_a2a_agents "非法跳步 O(1) 拦截回退件单自纠" "回退 allowedNext 自纠" "SyncFlow"
        d1s_source_cross_platform -> d1s_pkg_matrix_gate "跨面意见 / 发版 / 工单过矩阵闸" "Event / Action Input" "SyncFlow"
        d1s_source_kuma_subprojects -> d1s_pkg_matrix_gate "Kuma 遥测与子工程接入协议核" "通用协议包复用" "SyncFlow"
        d1s_pkg_matrix_gate -> d1s_pkg_pure_derivation "剥离 4 类 ball_kind × execution_stage" "角色/管道分离 + 守卫通过" "SyncFlow"
        d1s_pkg_pure_derivation -> d1s_mod_central_ledger "更新角色球权与 parent_item_id 事务树" "awaiting_child 挂起/吸收唤醒" "SyncFlow"
        d1s_mod_central_ledger -> d1s_mod_deadline_referee "在途活任务挂死线 dt (含拓扑接球 SLA)" "@nexus/timers 巡检" "SyncFlow"
        d1s_mod_central_ledger -> d1s_out_human_radar "球在人手：「待我接球」三秒看清" "只读雷达 · 不当邮差" "SyncFlow"
        d1s_mod_central_ledger -> d1s_out_cybernetics_dispatch "球在机器：发事件唤醒控制芯核" "EventLog 唤醒芯核" "EventFlow"
        d1s_mod_deadline_referee -> d1s_out_cybernetics_dispatch "dt≤0 二分 breach_kind 发 overdue 吹哨" "unaccepted_timeout | pledge_breach" "EventFlow"
        d1s_mod_deadline_referee -> d1s_out_literature_markov "归卷存史 · N=(I-Q)⁻¹ 预测步数/违约" "吸收马尔可夫实证统计" "SyncFlow"

        // E1-1 工程管理员经 /dev 开发者工作台修改并发布软件 关系
        s1_project_admin -> s1_devpage_sandbox "进入 /dev 开发者工作台沙盒改码" "HTTPS / SSE" "SyncFlow"
        s1_devpage_sandbox -> s1_preview_git "实时预览核验并合入 Git 裸仓" "preview-relay / git" "SyncFlow"
        s1_preview_git -> s1_inspect_deploy "触发发版 · 先过凭据安检闸" "inspect → deploy" "SyncFlow"
        s1_inspect_deploy -> s1_prod_target "跨机 SSH 七步发布与健康探活" "SSH / SFTP / Health" "SyncFlow"
        s1_inspect_deploy -> s1_event_log "同事务写 deploy.release.* 事件" "EventLog.emit" "EventFlow"
        s1_event_log -> s1_literature_archive "文献馆归卷形成可检索发版记录" "listAfter 游标归档" "SyncFlow"

        // E1-2 系统管理员 / 工程管理员经服务器控制台控制工程访问权 关系
        s2_system_admin -> s2_prod_acl_service "控制台管控全局组与工程访问权" "/prod 服务器控制台" "SyncFlow"
        s2_project_admin -> s2_prod_acl_service "授予/收回所辖工程的用户访问权" "工程级授权 (零 403)" "SyncFlow"
        s2_prod_acl_service -> s2_acl_archive "同事务落库并归档授权审计事件" "EventLog → 文献馆" "EventFlow"
        s2_regular_user -> s2_portal_auth_gate "普通用户访问 /apps 极简门户或工程应用" "HTTPS Cookie" "SyncFlow"
        s2_portal_auth_gate -> s2_prod_acl_service "实时校验该用户对目标工程可见性" "projects.canSee" "SyncFlow"
        s2_portal_auth_gate -> s2_target_prod_app "有权则注入身份头放行 (无权 403)" "auth_request 200/403" "SyncFlow"

        // E1-3 系统管理员 / 工程管理员经平台控制台控制开发与编辑权 关系
        s3_system_admin -> s3_dev_acl_registry "在平台控制台管控全局开发权与服务器组" "全局平台控制台" "SyncFlow"
        s3_project_admin -> s3_dev_acl_registry "赋予/收回他人编辑本工程权限" "project_members 协同赋权" "SyncFlow"
        s3_dev_acl_registry -> s3_dev_acl_archive "同事务落库并归档编辑权变更事件" "EventLog → 文献馆" "EventFlow"
        s3_collab_developer -> s3_dev_action_guard "在 /dev 工作台编辑该工程 / 预览 / 推 Git" "Cookie / Git Token" "SyncFlow"
        s3_dev_action_guard -> s3_dev_acl_registry "实时核验调用者对该工程的编辑权限" "工程级编辑权校验" "SyncFlow"
        s3_dev_action_guard -> s3_protected_project "有权则放行编辑与研发 (越界回 403)" "200 / 403" "SyncFlow"

        // E1-4 用户自建工程自动成为该工程管理员并获权 关系
        s4_creator_user -> s4_project_create_svc "提交新建工程请求 (slug + 标题)" "POST /api/v1/projects" "SyncFlow"
        s4_project_create_svc -> s4_auto_owner_grant "建表 + 建裸仓 + 绑定创建者为工程管理员" "原子建仓赋权" "SyncFlow"
        s4_project_create_svc -> s4_create_archive "同事务发 projects.project.created 入馆" "EventLog → 文献馆" "EventFlow"
        s4_auto_owner_grant -> s4_granted_dev_rights "跳 /dev 工作台并解锁开发者控制台跳板" "工程级开发权限" "SyncFlow"
        s4_auto_owner_grant -> s4_granted_prod_rights "解锁服务器控制台 (/prod) 访问管控权" "工程级访问管理" "SyncFlow"

        // E1-5 意见经 Prod 与 Dev 跨面流转并由系统管理员最终接收 关系
        s5_all_submitters -> s5_prod_feedback "在 /apps 门户抽屉或 /my-feedback 提意见" "POST /api/v1/feedback" "SyncFlow"
        s5_all_submitters -> s5_dev_feedback_pool "或在 /dev 工作台直提意见汇入同池" "Dev 同源提交" "SyncFlow"
        s5_prod_feedback -> s5_prod_dev_bridge "独立 Prod 机新意见入发件箱跨面流转" "face_bridge_outbox" "SyncFlow"
        s5_prod_dev_bridge -> s5_dev_feedback_pool "HMAC 签名幂等汇入 Dev 意见池并发事件" "POST /bridge/m2m/feedback" "SyncFlow"
        s5_dev_feedback_pool -> s5_sys_admin_receiver "平台控制台 /feedback 集中接收待分拣意见" "GET /api/v1/feedback" "SyncFlow"
        s5_sys_admin_receiver -> s5_queue_execution "系统管理员接收裁决：接受并原子入队" "POST .../accept" "SyncFlow"
        s5_queue_execution -> s5_settle_and_archive "任务收场置完结并沉淀入文献馆" "feedback.item.completed" "EventFlow"
        s5_settle_and_archive -> s5_prod_feedback "经 face-bridge 回写源 Prod 通知提问人" "POST /bridge/m2m/feedback-updates" "SyncFlow"

        // E1-6 事件经文献馆多业务域归卷、nx:// 对象穿透与 5×5 意图相变实证 关系
        s6_all_event_sources -> s6_event_log_table "业务/状态转移 emit 与 R223 遥测入库" "EventLog.emit / R223" "EventFlow"
        s6_event_log_table -> s6_archive_info_gate "升序游标 listAfter 零遗漏摄入" "Cursor Poll + Wakeup" "SyncFlow"
        s6_archive_info_gate -> s6_archive_correlator "过脱敏闸并聚合 business_domains[] 多域" "9 类凭据闸 + 多业务域" "SyncFlow"
        s6_archive_correlator -> s6_archive_index_db "锁定 origin_intent 记相变与 nx:// 锚点" "双意图列 + E2O×O2O" "SyncFlow"
        s6_archive_index_db -> s6_archive_search_ui "输出 /facets、5×5 相变率与马尔可夫预测" "5×5 相变 + N=(I-Q)⁻¹" "SyncFlow"
        s6_archive_search_ui -> s6_archive_readers "多业务域分面查阅与 nx:// 对象双向穿透" "E2O × O2O 穿透档案柜" "SyncFlow"
        s6_archive_readers -> s6_archive_search_ui "两级管理员校准多业务域/意图与反馈打标" "PATCH taxonomy / PUT feedback" "SyncFlow"

        // E1-7 Kuma 每机探活、kuma-bridge 防抖合并与掉线自动排障流 关系
        s7_local_kuma_sensor -> s7_prod_hosted_apps "本机回环高频探活 (/health)" "127.0.0.1 HTTP/TCP" "SyncFlow"
        s7_local_kuma_sensor -> s7_prod_uptime_panel "本机 /prod 控制台零隧道直读状态灯号" "127.0.0.1:8290 TTL 缓存" "SyncFlow"
        s7_local_kuma_sensor -> s7_dev_kuma_bridge "跨机拉取心跳 · 连续 2 次失败防抖" "tools/kuma-bridge.ts" "EventFlow"
        s7_dev_kuma_bridge -> s7_r223_archive "整机≥3掉线并1卷 / 单掉线 / 恢复记时长" "127.0.0.1 POST /api/event" "EventFlow"
        s7_r223_archive -> s7_core_triage "文献馆因果归卷 · 游标唤醒控制芯核" "EventLog 游标 + 案卷归档" "SyncFlow"
        s7_r223_archive -> s7_system_admin_host "整机≥3服务掉线合并 1 卷报系统管理员" "防刷屏告警 & 存史" "SyncFlow"
        s7_core_triage -> s7_stalker_handoff "单服务掉线过 30m 熔断自动派沙盒修码" "queue → Dev OpenHands 沙盒" "SyncFlow"
        s7_stalker_handoff -> s7_project_admin_release "Stalker 将发版球切给工程管理员预览发布" "ball_kind=project_admin" "SyncFlow"

        // E1-8 控制芯核去官僚化自动排障与跨面路由治理闭环 关系
        s8_prod_signals -> s8_eventlog_case_ledger "汇入 Kuma 告警、网关异动与跨面意见" "R223 / face-bridge" "EventFlow"
        s8_dev_runtime_signals -> s8_eventlog_case_ledger "汇入 Stalker 违约吹哨、安检与回执" "EventLog.emit" "EventFlow"
        s8_eventlog_case_ledger -> s8_rules_triage_engine "同源因果归卷 · 游标唤醒规则引擎" "listAfter 游标唤醒" "SyncFlow"
        s8_rules_triage_engine -> s8_direct_auto_dispatch "常规故障过三道熔断：免审批自动派单" "去官僚化自动派单" "SyncFlow"
        s8_direct_auto_dispatch -> s8_openhands_stalker_ball "入队列唤醒 Dev OpenHands 沙盒排障" "enqueueInternal → 沙盒" "SyncFlow"
        s8_rules_triage_engine -> s8_route_confirm_card "改 Prod 路由表 (或高危写)：停靠待确认单" "附规则版本与分诊依据" "SyncFlow"
        s8_eventlog_case_ledger -> s8_system_admin_governor "提供案卷总账与 /why 全链因果溯源" "文献馆溯源视图" "SyncFlow"
        s8_system_admin_governor -> s8_route_confirm_card "系统管理员批准待确认单 (记真实 actorId)" "两阶段原子确认" "SyncFlow"
        s8_route_confirm_card -> s8_face_bridge_ai_gateway "经 face-bridge 跨面签名下发 Prod 生效" "HMAC 跨面签名 → upsertRoute" "SyncFlow"
        s8_face_bridge_ai_gateway -> s8_receipt_settlement "Prod 路由生效回执归档文献馆核销" "跨面回执归档" "EventFlow"
        s8_openhands_stalker_ball -> s8_receipt_settlement "沙盒 6 键回执归档文献馆沉淀治理史" "receipts → 结案归档" "EventFlow"
        s8_receipt_settlement -> s8_system_admin_governor "回标有效/误报复盘 · 校准熔断与规则" "文献馆现实反馈打标" "SyncFlow"

        // === L2-D 现状多机部署拓扑 (3 机借隧道过渡态) ===
        current_multi_server_env = deploymentEnvironment "CurrentMultiServer" {
            deploymentNode "左1 · 访问终端与企业身份源" "" "Deployment Zone" {
                deploy_dev_terminal = infrastructureNode "工程管理员 & 系统管理员 (devpage)" "工程管理员修改与发布所辖软件；系统管理员在 dev 管控开发权、接收流转意见并把守审批闸门。" "devpage / Git Smart HTTP" "Implemented,DevFace"
                deploy_pub_browser = infrastructureNode "普通用户 / 两级管理员 (公网登录)" "公网环境无企业单点，走账号口令登录生产机 #1 的 /apps 大厅与生产应用、提意见、管理工程访问权。" "公网 HTTPS · 本地账号口令" "Implemented,ProdFace"
                deploy_lan_browser = infrastructureNode "普通用户 / 两级管理员 (内网登录)" "在企业内网经企业单点登录访问生产机 #2 的 /apps 大厅、业务应用、意见提交与工程访问授权。" "内网 HTTPS · 企业单点登录" "Implemented,ProdFace"
                deploy_enterprise_oidc = infrastructureNode "企业内网 OIDC 身份中心" "企业域内统一身份中心，仅对接内网生产机 #2 完成企业员工单点登录与首登建号（公网机不接企业单点）。" "OIDC / OAuth 2.0 PKCE" "External,Implemented,ProdFace"
            }
            deploymentNode "左2上 · 服务器 ① 公网轻量主机（兼跳板 + 生产机 #1）" "" "Deployment Zone" {
                deploy_edge_relay = infrastructureNode "公网 Nginx & SSH 反向隧道中转池" "公网机双通道职责：① 开反向隧道帮无域名的内网开发机 ② 暴露研发入口，并中继内网生产机 ③ 隧道；② 本机生产面 TLS 与门卫。" "Nginx 443 + OpenSSH (-R 回环池)" "Implemented"
                deploy_prod1_core = infrastructureNode "本机生产面实例 #1 (Nexus prod + 库 #1)" "独立生产业务机 #1：无企业单点，提供本地登录、auth_request 验票、/apps 大厅、AI 网关、热备，并零隧道直读本机 :8290 Kuma。" "NEXUS_FACE_MODE=prod · 公网口令" "Implemented,ProdFace"
                deploy_prod1_apps = infrastructureNode "本机托管业务应用群 (生产机 #1)" "部署在生产机 #1 本机的线上业务应用：受本机 Nginx + prod #1 验票保护，由开发机 ② 跨机发布、本机定时热备。" "公网生产业务服务与业务库" "Implemented,ProdFace"
                deploy_prod1_kuma = infrastructureNode "本机 Kuma 传感器 #1 (127.0.0.1:8290)" "『每机一份』第 1 份：本机无头探测生产机 #1 各服务存活；本机 prod #1 零隧道直读，开发机监控桥远端汇聚翻转。" "uptime-kuma.service (无头传感器 #1)" "Implemented"
            }
            deploymentNode "左2下 · 服务器 ③ 企业内网生产主机（独立生产机 #2）" "" "Deployment Zone" {
                deploy_prod2_core = infrastructureNode "本机生产面实例 #2 (内网 Nginx + prod + 库 #2)" "独立内网生产业务机 #2：与生产机 #1 同构平权，区别在接入企业 OIDC 单点登录；独立运行 /apps 大厅并零隧道直读本机 :8290 Kuma。" "NEXUS_FACE_MODE=prod · 企业 OIDC" "Implemented,ProdFace"
                deploy_prod2_apps = infrastructureNode "内网托管业务应用群 (生产机 #2)" "部署在生产机 #2 本机的企业内网业务应用：受本机 auth_request 鉴权保护，内网员工单点访问，由开发机 ② 经中继隧道发版。" "企业域内生产业务服务与业务库" "Implemented,ProdFace"
                deploy_prod2_kuma = infrastructureNode "本机 Kuma 传感器 #3 (127.0.0.1:8290)" "『每机一份』第 3 份：宿住在内网生产机 #2 本机的无头 Kuma 传感器，供本机 prod #2 直读状态，并由开发机监控桥远端监测。" "uptime-kuma.service (无头传感器 #3)" "Implemented"
            }
            deploymentNode "左3 · 服务器 ② 内网开发中枢主机（dev 机 · 无域名借隧道）" "" "Deployment Zone" {
                deploy_dev_runtime = infrastructureNode "服务端预览池 + AI 沙盒 + 开发库/裸仓" "吃算力与磁盘的 AI 编码沙盒、服务端预览进程池、Git 裸仓与开发库全部落在本机，与所有生产业务机彻底物理隔离。" "子进程池 / Git Bare / 独立开发库" "Database,Implemented,DevFace"
                deploy_dev_api = infrastructureNode "开发面 API 引擎 (dev) + 隧道客户端" "真正的开发专机：无公网域名，在左 2 公网机 ① 开 SSH -R 隧道帮忙接入；统一向两台生产机发版并承载 mcp-gateway、agent-topology、追溯、控制芯核与文献馆。" "NEXUS_FACE_MODE=dev + tunnel.ts" "Implemented,DevFace"
                deploy_dev_kuma_bridge = infrastructureNode "本机 Kuma #2 (:8290) + kuma-bridge (驻 Dev 机)" "同时驻留在服务器 ②（Dev 开发机）本机：Kuma #2 探测开发机自身；kuma-bridge 经隧道拉取两台生产机的 Kuma 心跳，同机回环把离线告警推入 Dev。" "驻服务器 ② 本机：Kuma #2 + kuma-bridge" "Implemented"
            }
            deploymentNode "左4 · 边界外纯外部第三方云服务" "" "Deployment Zone" {
                deploy_cloud_ai = infrastructureNode "上游 AI 模型服务 (纯外部 API)" "外部大模型推理 API：同时支撑左 3 开发机的 AI 编码会话/分诊，以及左 2 各独立生产机的 AI 网关模型中继。" "OpenAI Compatible SSE (绕代理)" "External,Implemented"
                deploy_cloud_cos = infrastructureNode "云对象存储 COS (多生产机共桶分前缀容灾)" "第三方公有云容灾桶：左 2 的生产机 #1 与生产机 #2 各自独立将热备归档手动推入同一容灾桶的不同主机前缀目录。" "HTTPS / COS Auth v5 (绕代理)" "External,Implemented,ProdFace"
            }

            // L2-D 现状多机部署拓扑 (3 机借隧道过渡态) 连接关系
            deploy_dev_terminal -> deploy_edge_relay "公网域名访问研发台 / Git (借跳板)" "HTTPS 443" "SyncFlow"
            deploy_pub_browser -> deploy_edge_relay "公网口令登录大厅与生产应用 #1" "HTTPS 443" "SyncFlow"
            deploy_lan_browser -> deploy_prod2_core "企业域内直连大厅与生产应用 #2" "内网 HTTPS 443" "SyncFlow"
            deploy_enterprise_oidc -> deploy_prod2_core "企业内网 OIDC 单点登录回调" "OIDC PKCE" "ExternalFlow"
            deploy_edge_relay -> deploy_prod1_core "本机生产大厅与 auth_request 验票" "127.0.0.1 回环" "SyncFlow"
            deploy_prod1_core -> deploy_prod1_apps "鉴权放行 · 本机热备与工单 (#1)" "127.0.0.1 / fs" "SyncFlow"
            deploy_prod1_apps -> deploy_prod1_kuma "本机 Kuma #1 探测与零隧道直读" "127.0.0.1:8290" "SyncFlow"
            deploy_prod2_core -> deploy_prod2_apps "鉴权放行 · 本机热备与工单 (#2)" "127.0.0.1 / fs" "SyncFlow"
            deploy_prod2_apps -> deploy_prod2_kuma "本机 Kuma #3 探测与零隧道直读" "127.0.0.1:8290" "SyncFlow"
            deploy_prod2_core -> deploy_edge_relay "内网机打运维隧道至公网机中继" "SSH -R 保活" "EventFlow"
            deploy_dev_api -> deploy_edge_relay "开发机无域名 · 打 SSH -R 隧道借口" "tools/tunnel.ts (-R)" "EventFlow"
            deploy_edge_relay -> deploy_dev_api "隧道转发 /dev · /git · /preview" "Reverse Tunnel HTTP/WS" "SyncFlow"
            deploy_dev_api -> deploy_dev_runtime "起停预览与沙盒 · 读写开发库/裸仓" "127.0.0.1 / git / Drizzle" "SyncFlow"
            deploy_dev_kuma_bridge -> deploy_dev_api "监控桥聚合状态变化推事件 (R223)" "POST /api/event · Bearer" "EventFlow"
            deploy_dev_api -> deploy_prod1_apps "跨机 SSH 七步发布至生产机 #1" "SSH / SFTP" "SyncFlow"
            deploy_prod1_kuma -> deploy_dev_kuma_bridge "隧道拉取 Kuma #1 心跳与离线告警" "SSH 前隧 → kuma-bridge" "EventFlow"
            deploy_dev_api -> deploy_prod2_core "经公网中继隧道七步发布至生产机 #2" "SSH via Relay Tunnel" "SyncFlow"
            deploy_prod2_kuma -> deploy_dev_kuma_bridge "隧道拉取 Kuma #3 心跳与离线告警" "SSH 前隧 → kuma-bridge" "EventFlow"
            deploy_dev_api -> deploy_cloud_ai "开发面 AI 会话推理 / 安检 / 分诊" "HTTPS SSE (绕代理)" "ExternalFlow"
            deploy_prod1_core -> deploy_cloud_cos "生产机 #1 手动推云容灾 (前缀 1)" "HTTPS COS v5" "ExternalFlow"
            deploy_prod2_core -> deploy_cloud_cos "生产机 #2 手动推云容灾 (前缀 2)" "HTTPS COS v5" "ExternalFlow"
        }

        // === L2-D 期望多机部署架构 (纯粹公网 Dev 专机 + 纯粹 Prod 服务器群) ===
        target_multi_server_env = deploymentEnvironment "TargetMultiServer" {
            deploymentNode "左1 · 访问终端与身份源" "" "Deployment Zone" {
                target_dev_terminal = infrastructureNode "工程管理员 & 系统管理员 (研发台 / Git)" "直连公网 Dev 专机域名进入 /dev 开发者工作台或平台控制台；亦可从 Prod /apps 门户点击同步手势 _blank 新标签跳板签发 60s 单点票免密直达对端。" "浏览器 /dev 工作台 / 平台控制台 / Git CLI" "Implemented,DevFace"
                target_prod_browser = infrastructureNode "普通用户 / 两级管理员 (访问 Prod)" "访问纯粹 Prod 生产专机：公网环境走本地账号口令登录（无企业单点），企业内网环境走企业 OIDC 单点登录；进入 /apps 大厅、线上应用、权限管控与提意见。" "公网口令登录 / 内网企业单点" "Implemented,ProdFace"
                target_enterprise_oidc = infrastructureNode "企业内网 OIDC 身份中心 (仅内网启用)" "企业域内统一认证中心：仅当该台 Prod 部署于企业内网并配齐 OIDC_* 时启用单点登录与首登建号（公网 Prod 不启用）。" "OIDC / OAuth 2.0 PKCE" "External,Implemented,ProdFace"
            }
            deploymentNode "左2 · 纯粹 Prod 生产专机（公网免单点 / 内网接企业单点 · 可扩 N 台）" "" "Deployment Zone" {
                target_prod_core = infrastructureNode "生产网关 + Nexus 生产面实例 (prod + 独立库)" "100% 纯粹生产专机核心（0 开发代理、0 跳板）：公网机走口令登录、内网机接企业单点；负责 auth_request 验票、/apps 大厅、AI 网关、热备，并将用户名单（不含口令）与意见同步至公网 Dev 机。" "Nginx 443 + NEXUS_FACE_MODE=prod" "Implemented,ProdFace"
                target_prod_apps = infrastructureNode "本机托管业务应用群 (线上生产服务与库)" "宿住在生产专机本机的线上业务应用：统一由本机 Nginx auth_request 向本机 prod 单点验票放行（注入 X-Nexus-User/Role），本机定时热备。" "各工程生产进程与业务库" "Implemented,ProdFace"
                target_prod_kuma = infrastructureNode "本机 Kuma 传感器 (127.0.0.1:8290)" "『每机一份』生产专机无头传感器：探测本机各生产服务存活，供本机 prod 零隧道直读，并供公网 Dev 监控桥拉取心跳。" "uptime-kuma.service (每机一份)" "Implemented"
            }
            deploymentNode "左3 · 纯粹公网 Dev 中枢专机（独立公网域名 · 0 生产业务载荷）" "" "Deployment Zone" {
                target_dev_runtime = infrastructureNode "常驻 OpenHands 引擎 + 预览池 + 开发库/裸仓" "单实例常驻 OpenHands Agent Server（毫秒级唤醒长保留问答与沙盒工位，双路径挂载 mcp-gateway 工程 Skill/MCP）、实时预览池、Git 裸仓与开发库全部在本机闭环。" "单实例 OpenHands Server / 预览池 / Git 裸仓" "Database,Implemented,DevFace"
                target_dev_core = infrastructureNode "公网 Dev 网关 & 开发面 API 中枢" "纯粹公网开发中枢：0 生产载荷；经 face-bridge 接收各 Prod 名单、换票与意见并下发 AI 路由；单跳发版并承载 mcp-gateway、agent-topology、追溯、控制芯核与文献馆。" "Nginx + NEXUS_FACE_MODE=dev + face-bridge" "Implemented,DevFace"
                target_dev_kuma_bridge = infrastructureNode "本机 Kuma (:8290) + kuma-bridge (驻公网 Dev 专机)" "与控制芯核同驻公网 Dev 专机本机：本机 Kuma 探测 Dev 自身；kuma-bridge 跨机拉取各台 Prod 机的 Kuma 心跳，同机 127.0.0.1 回环把离线告警推入芯核。" "驻公网 Dev 专机本机：Kuma + kuma-bridge" "Implemented"
            }
            deploymentNode "左4 · 边界外纯外部第三方云服务" "" "Deployment Zone" {
                target_cloud_ai = infrastructureNode "上游 AI 模型服务 (纯外部 API)" "外部大模型推理 API：同时支撑左 3 公网 Dev 专机的 AI 编码/安检/分诊，以及左 2 各 Prod 专机的生产 AI 网关中继。" "OpenAI Compatible SSE (绕代理)" "External,Implemented"
                target_cloud_cos = infrastructureNode "云对象存储 COS (共桶分主机前缀容灾)" "第三方公有云容灾桶：左 2 各台纯粹 Prod 生产专机各自独立将热备推入同一容灾桶的不同主机前缀目录。" "HTTPS / COS Auth v5 (绕代理)" "External,Implemented,ProdFace"
            }

            // L2-D 期望多机部署架构 (纯粹公网 Dev 专机 + 纯粹 Prod 服务器群) 连接关系
            target_dev_terminal -> target_dev_core "公网直连 /dev 或 60s 单点换票进入" "HTTPS 443 直连 / #fragment 换票" "SyncFlow"
            target_prod_browser -> target_prod_core "公网口令登录 / 内网单点访问" "HTTPS 443" "SyncFlow"
            target_enterprise_oidc -> target_prod_core "仅内网 Prod 启用 OIDC 单点回调" "OIDC PKCE (按需启用)" "ExternalFlow"
            target_prod_core -> target_prod_apps "auth_request 单点验票 · 本机热备" "127.0.0.1 / fs" "SyncFlow"
            target_prod_apps -> target_prod_kuma "本机 Kuma 探测与零隧道直读" "127.0.0.1:8290" "SyncFlow"
            target_dev_core -> target_dev_runtime "起停常驻 OpenHands 与预览 · 读写库仓" "127.0.0.1 / git / Drizzle" "SyncFlow"
            target_dev_kuma_bridge -> target_dev_core "多机监控桥聚合状态变化推芯核 (R223)" "127.0.0.1 POST /api/event" "EventFlow"
            target_prod_core -> target_dev_core "face-bridge 无口令名单同步与换票" "HMAC-SHA256 M2M + Nonce 防重放" "SyncFlow"
            target_prod_core -> target_dev_core "face-bridge 跨面意见上报与结论回写" "Outbox 退避发件箱 + HMAC M2M" "SyncFlow"
            target_dev_core -> target_prod_apps "单跳七步发布 (直连 / 单跳隧道)" "SSH / 单跳运维隧道" "SyncFlow"
            target_prod_kuma -> target_dev_kuma_bridge "拉取各 Prod 机 Kuma 心跳与离线告警" "单跳隧道 → kuma-bridge" "EventFlow"
            target_dev_core -> target_cloud_ai "开发面 AI 会话推理 / 安检 / 分诊" "HTTPS SSE (绕代理)" "ExternalFlow"
            target_prod_core -> target_cloud_cos "各 Prod 机手动推云容灾 (分主机前缀)" "HTTPS COS v5" "ExternalFlow"
        }

    }

    views {
        systemContext nexus_platform "L1_SystemContext" "L1 系统上下文" {
            include *
            autoLayout lr
        }

        container nexus_platform "L2_Containers" "L2 容器视图" {
            include web_spa
            include edge_nginx
            include prod_api_server
            include prod_db_storage
            include dev_api_server
            include preview_runtime
            include dev_db_storage
            include hosted_apps_runtime
            include uptime_kuma_runtime
            include regular_user
            include system_admin
            include project_admin
            include enterprise_oidc
            include external_event_sources
            include cloud_object_storage
            include upstream_ai_models
            autoLayout lr
        }

        deployment * "CurrentMultiServer" "L2D_CurrentDeployment" "L2-D 多机部署（现状拓扑）" {
            include *
            autoLayout lr
        }

        deployment * "TargetMultiServer" "L2D_TargetDeployment" "L2-D 多机部署（期望架构）" {
            include *
            autoLayout lr
        }

        component l3_components_container "L3_Components" "L3 全模块依赖全景" {
            include *
            autoLayout tb
        }

        component o1_ontology_container "O1_EnterpriseOntology" "O1 企业操作型本体与统一护栏全景：客观事实本体 (Is) × DEMO 事务树 × 过程相变史 × 控制芯核护栏 (Ought)" {
            include *
            autoLayout lr
        }

        component d1_protocol_container "D1_SevenLettersMatrix" "D1-1 七类信：智能体三维行为语法与 8×8 状态转移网" {
            include *
            autoLayout lr
        }

        dynamic d1s_stalker_container "D1S_StalkerMonitoring" "D1-2 Stalker 中心监控：A2A 分层、矩阵过闸与人类追溯视图" {
            d1s_source_a2a_agents -> d1s_pkg_matrix_gate "A2A 任务态投射为七类信事件"
            d1s_pkg_matrix_gate -> d1s_source_a2a_agents "非法跳步 O(1) 拦截回退件单自纠"
            d1s_source_cross_platform -> d1s_pkg_matrix_gate "跨面意见 / 发版 / 工单过矩阵闸"
            d1s_source_kuma_subprojects -> d1s_pkg_matrix_gate "Kuma 遥测与子工程接入协议核"
            d1s_pkg_matrix_gate -> d1s_pkg_pure_derivation "剥离 4 类 ball_kind × execution_stage"
            d1s_pkg_pure_derivation -> d1s_mod_central_ledger "更新角色球权与 parent_item_id 事务树"
            d1s_mod_central_ledger -> d1s_mod_deadline_referee "在途活任务挂死线 dt (含拓扑接球 SLA)"
            d1s_mod_central_ledger -> d1s_out_human_radar "球在人手：「待我接球」三秒看清"
            d1s_mod_central_ledger -> d1s_out_cybernetics_dispatch "球在机器：发事件唤醒控制芯核"
            d1s_mod_deadline_referee -> d1s_out_cybernetics_dispatch "dt≤0 二分 breach_kind 发 overdue 吹哨"
            d1s_mod_deadline_referee -> d1s_out_literature_markov "归卷存史 · N=(I-Q)⁻¹ 预测步数/违约"
            autoLayout lr
        }

        dynamic s1_flow_container "E1_1_ModifyPublish" "E1-1 工程管理员经 /dev 开发者工作台修改并发布软件" {
            s1_project_admin -> s1_devpage_sandbox "进入 /dev 开发者工作台沙盒改码"
            s1_devpage_sandbox -> s1_preview_git "实时预览核验并合入 Git 裸仓"
            s1_preview_git -> s1_inspect_deploy "触发发版 · 先过凭据安检闸"
            s1_inspect_deploy -> s1_prod_target "跨机 SSH 七步发布与健康探活"
            s1_inspect_deploy -> s1_event_log "同事务写 deploy.release.* 事件"
            s1_event_log -> s1_literature_archive "文献馆归卷形成可检索发版记录"
            autoLayout lr
        }

        dynamic s2_flow_container "E1_2_ProdAccessControl" "E1-2 系统管理员 / 工程管理员经服务器控制台控制工程访问权" {
            s2_system_admin -> s2_prod_acl_service "控制台管控全局组与工程访问权"
            s2_project_admin -> s2_prod_acl_service "授予/收回所辖工程的用户访问权"
            s2_prod_acl_service -> s2_acl_archive "同事务落库并归档授权审计事件"
            s2_regular_user -> s2_portal_auth_gate "普通用户访问 /apps 极简门户或工程应用"
            s2_portal_auth_gate -> s2_prod_acl_service "实时校验该用户对目标工程可见性"
            s2_portal_auth_gate -> s2_target_prod_app "有权则注入身份头放行 (无权 403)"
            autoLayout lr
        }

        dynamic s3_flow_container "E1_3_DevPermissionControl" "E1-3 系统管理员 / 工程管理员经平台控制台控制开发与编辑权" {
            s3_system_admin -> s3_dev_acl_registry "在平台控制台管控全局开发权与服务器组"
            s3_project_admin -> s3_dev_acl_registry "赋予/收回他人编辑本工程权限"
            s3_dev_acl_registry -> s3_dev_acl_archive "同事务落库并归档编辑权变更事件"
            s3_collab_developer -> s3_dev_action_guard "在 /dev 工作台编辑该工程 / 预览 / 推 Git"
            s3_dev_action_guard -> s3_dev_acl_registry "实时核验调用者对该工程的编辑权限"
            s3_dev_action_guard -> s3_protected_project "有权则放行编辑与研发 (越界回 403)"
            autoLayout lr
        }

        dynamic s4_flow_container "E1_4_SelfCreateProject" "E1-4 用户自建工程自动成为该工程管理员并获权" {
            s4_creator_user -> s4_project_create_svc "提交新建工程请求 (slug + 标题)"
            s4_project_create_svc -> s4_auto_owner_grant "建表 + 建裸仓 + 绑定创建者为工程管理员"
            s4_project_create_svc -> s4_create_archive "同事务发 projects.project.created 入馆"
            s4_auto_owner_grant -> s4_granted_dev_rights "跳 /dev 工作台并解锁开发者控制台跳板"
            s4_auto_owner_grant -> s4_granted_prod_rights "解锁服务器控制台 (/prod) 访问管控权"
            autoLayout lr
        }

        dynamic s5_flow_container "E1_5_CrossFaceFeedback" "E1-5 意见经 Prod 与 Dev 跨面流转并由系统管理员最终接收" {
            s5_all_submitters -> s5_prod_feedback "在 /apps 门户抽屉或 /my-feedback 提意见"
            s5_all_submitters -> s5_dev_feedback_pool "或在 /dev 工作台直提意见汇入同池"
            s5_prod_feedback -> s5_prod_dev_bridge "独立 Prod 机新意见入发件箱跨面流转"
            s5_prod_dev_bridge -> s5_dev_feedback_pool "HMAC 签名幂等汇入 Dev 意见池并发事件"
            s5_dev_feedback_pool -> s5_sys_admin_receiver "平台控制台 /feedback 集中接收待分拣意见"
            s5_sys_admin_receiver -> s5_queue_execution "系统管理员接收裁决：接受并原子入队"
            s5_queue_execution -> s5_settle_and_archive "任务收场置完结并沉淀入文献馆"
            s5_settle_and_archive -> s5_prod_feedback "经 face-bridge 回写源 Prod 通知提问人"
            autoLayout lr
        }

        dynamic s6_flow_container "E1_6_ArchiveSearch" "E1-6 事件经文献馆多业务域归卷、nx:// 对象穿透与 5×5 意图相变实证" {
            s6_all_event_sources -> s6_event_log_table "业务/状态转移 emit 与 R223 遥测入库"
            s6_event_log_table -> s6_archive_info_gate "升序游标 listAfter 零遗漏摄入"
            s6_archive_info_gate -> s6_archive_correlator "过脱敏闸并聚合 business_domains[] 多域"
            s6_archive_correlator -> s6_archive_index_db "锁定 origin_intent 记相变与 nx:// 锚点"
            s6_archive_index_db -> s6_archive_search_ui "输出 /facets、5×5 相变率与马尔可夫预测"
            s6_archive_search_ui -> s6_archive_readers "多业务域分面查阅与 nx:// 对象双向穿透"
            s6_archive_readers -> s6_archive_search_ui "两级管理员校准多业务域/意图与反馈打标"
            autoLayout lr
        }

        dynamic s7_flow_container "E1_7_KumaMonitoringFlow" "E1-7 Kuma 每机探活、kuma-bridge 防抖合并与掉线自动排障流" {
            s7_local_kuma_sensor -> s7_prod_hosted_apps "本机回环高频探活 (/health)"
            s7_local_kuma_sensor -> s7_prod_uptime_panel "本机 /prod 控制台零隧道直读状态灯号"
            s7_local_kuma_sensor -> s7_dev_kuma_bridge "跨机拉取心跳 · 连续 2 次失败防抖"
            s7_dev_kuma_bridge -> s7_r223_archive "整机≥3掉线并1卷 / 单掉线 / 恢复记时长"
            s7_r223_archive -> s7_core_triage "文献馆因果归卷 · 游标唤醒控制芯核"
            s7_r223_archive -> s7_system_admin_host "整机≥3服务掉线合并 1 卷报系统管理员"
            s7_core_triage -> s7_stalker_handoff "单服务掉线过 30m 熔断自动派沙盒修码"
            s7_stalker_handoff -> s7_project_admin_release "Stalker 将发版球切给工程管理员预览发布"
            autoLayout lr
        }

        dynamic s8_flow_container "E1_8_SysAdminCoreGovernance" "E1-8 控制芯核去官僚化自动排障与跨面路由治理闭环" {
            s8_prod_signals -> s8_eventlog_case_ledger "汇入 Kuma 告警、网关异动与跨面意见"
            s8_dev_runtime_signals -> s8_eventlog_case_ledger "汇入 Stalker 违约吹哨、安检与回执"
            s8_eventlog_case_ledger -> s8_rules_triage_engine "同源因果归卷 · 游标唤醒规则引擎"
            s8_rules_triage_engine -> s8_direct_auto_dispatch "常规故障过三道熔断：免审批自动派单"
            s8_direct_auto_dispatch -> s8_openhands_stalker_ball "入队列唤醒 Dev OpenHands 沙盒排障"
            s8_rules_triage_engine -> s8_route_confirm_card "改 Prod 路由表 (或高危写)：停靠待确认单"
            s8_eventlog_case_ledger -> s8_system_admin_governor "提供案卷总账与 /why 全链因果溯源"
            s8_system_admin_governor -> s8_route_confirm_card "系统管理员批准待确认单 (记真实 actorId)"
            s8_route_confirm_card -> s8_face_bridge_ai_gateway "经 face-bridge 跨面签名下发 Prod 生效"
            s8_face_bridge_ai_gateway -> s8_receipt_settlement "Prod 路由生效回执归档文献馆核销"
            s8_openhands_stalker_ball -> s8_receipt_settlement "沙盒 6 键回执归档文献馆沉淀治理史"
            s8_receipt_settlement -> s8_system_admin_governor "回标有效/误报复盘 · 校准熔断与规则"
            autoLayout lr
        }

        styles {
            element "Person" {
                shape Person
                background #2b59c3
                color #ffffff
            }
            element "Software System" {
                background #1d3f8f
                color #ffffff
            }
            element "External" {
                background #61666b
                color #ffffff
            }
            element "Container" {
                background #2b59c3
                color #ffffff
            }
            element "Database" {
                shape Cylinder
                background #2149a6
                color #ffffff
            }
            element "Component" {
                background #ffffff
                color #0f1115
                stroke #2b59c3
            }
            element "InProgress" {
                background #fffbeb
                color #78350f
                stroke #d97706
            }
            element "Planned" {
                background #f5f3ff
                color #4c1d95
                stroke #7c3aed
                border dashed
            }
            relationship "Relationship" {
                routing Orthogonal
                color #64748b
            }
            relationship "EventFlow" {
                dashed true
                color #0f7b52
            }
            relationship "ContractFlow" {
                dashed true
                color #2b59c3
            }
            relationship "PlannedFlow" {
                dashed true
                color #7c3aed
            }
        }
    }
}
