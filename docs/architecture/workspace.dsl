workspace "Nexus 平台架构" "基于 nexus2 main (93db711) 真实代码基线（20 已落地模块 + 7 基础包 + 2 应用）与控制芯核规划（2）构建" {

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
            project_admin = person "工程管理员 (开发者)" "具体工程（如证书工程）管理员：在 dev 改码/预览/发版并赋予其他用户编辑本工程权限；在 prod 管理本工程用户访问权。" "Implemented"
            regular_user = person "普通用户" "登录生产面应用大厅使用被授权工程应用、提交意见；自建新工程时自动成为该工程的工程管理员。" "Implemented,ProdFace"
            system_admin = person "系统管理员" "全平台最高治理角色：在 dev 管控全局开发权与服务器组、接收流转意见与芯核审批；在 prod 管控全局访问权、并号与容灾。" "Implemented"
        }
        group "入站 · 身份认证源" {
            enterprise_oidc = softwareSystem "企业 OIDC IdP" "统一身份提供方，经授权码回调注入单点登录身份并完成后端校验。" "External,Implemented"
        }
        group "入站 · 监控与外部事件源" {
            uptime_kuma = softwareSystem "自建监控 Uptime-Kuma" "同机自建的独立可用性观测系统（非 Nexus 内核代码仓）：告警桥推宕机事件入库（规划），平台只读拉取状态页（已落地）。" "External,Implemented"
            external_event_sources = softwareSystem "外部机器事件源 (R223)" "自动化脚本与外部探测器，持按源签发 Bearer 令牌向控制芯核推送 UTF-8 事件。" "External,Planned,DevFace"
        }
        group "出站 · 托管运行与异地容灾" {
            hosted_app_servers = softwareSystem "在册托管业务应用生态" "平台托管的自建线上业务应用群（分布在边缘兼任机与在册集群），承接七步发布、鉴权保护、热备与数据工单。" "External,Implemented"
            cloud_object_storage = softwareSystem "云对象存储 COS" "异地容灾远端对象存储（零 SDK 分片上传、排除 registry、仅手动触发）。" "External,Implemented,ProdFace"
        }
        group "出站 · AI 模型推理上游" {
            upstream_ai_models = softwareSystem "上游 AI 模型服务" "集中式大模型推理上游，支撑会话代理、安检事后问、AI 网关中继与控制芯核分诊。" "External,Implemented"
        }

        nexus_platform = softwareSystem "Nexus 平台内核" "前后端完全分离的研发与托管应用平台：统一身份、AI 会话协作、预览发布、热备容灾、数据工单与控制芯核。" "Core,Implemented" {
            // === L2: 容器视图 (真实进程形态) ===
            group "自建功能域 · 前端与统一接入" {
                web_spa = container "前端 SPA (apps/web)" "承载全角色 Web 界面（/apps 应用大厅、devpage 开发工作台、权限与意见管理页），仅经 @nexus/api-client 调网关。" "React / Vite / TanStack Router" "Implemented"
                edge_nginx = container "统一反代与鉴权网关 (Nginx)" "统一流量入口功能：托管 SPA 静态包、承接 Git CLI / OIDC / 事件入站、执行 auth_request 鉴权并分流。" "Nginx / TLS 1.3 / auth_request" "Implemented"
            }
            group "自建功能域 · 生产面治理核心 (prod · 每台生产机独立部署)" {
                prod_api_server = container "生产面 API 服务 (apps/api · prod)" "生产治理功能核心：承载统一认证、应用大厅、AI 网关、生产热备、数据地图、工单与容灾扩展（屏蔽开发面功能）。" "Node 24+ / Hono · NEXUS_FACE_MODE=prod" "Implemented,ProdFace"
                prod_db_storage = container "生产面关系库 & 热备/工单存储" "生产治理域持久化存储：独立关系库与 EventLog、0600 平台注册表快照、定时热备归档与工单暂存。" "PostgreSQL / PGlite / 0600 快照" "Database,Implemented,ProdFace"
            }
            group "自建功能域 · 开发面研发中枢 (dev · 全局唯一发版源)" {
                dev_api_server = container "开发面 API 引擎 (apps/api · dev)" "研发与控制功能核心：承载 AI 会话、任务队列、安检、服务器与七步发布、工程文档、预览中继、批量派单与控制芯核。" "Node 24+ / Hono · NEXUS_FACE_MODE=dev" "Implemented,DevFace"
                preview_runtime = container "服务端预览池 & OpenHands / AI 沙盒引擎" "单实例常驻 OpenHands Agent Server 与可插拔无头适配器：支撑长保留问答会话与按需 Git 工作树沙盒，预留统一 Skill/MCP 能力网关。" "OpenHands Agent Server (常驻) + 预览端口池" "Implemented,DevFace"
                dev_db_storage = container "开发面关系库 & Git 裸仓存储" "开发研发域持久化存储：独立数据库（含控制芯核 EventLog 游标）、工程 Git 裸仓与文档分片存储。" "PostgreSQL / PGlite / Git Bare" "Database,Implemented,DevFace"
            }
            group "自建功能域 · 在册托管应用运行时" {
                hosted_apps_runtime = container "在册托管业务应用群" "平台承载的自建线上业务应用功能域（非外部第三方）：受网关 auth_request 保护，由开发面发布投产，由生产面热备/工单治理。" "自建业务服务与业务库 (独立于 prod/dev 内核)" "Implemented"
            }
            group "自建功能域 · 独立可用性监控" {
                uptime_kuma_runtime = container "Uptime-Kuma (每机一份) + kuma-bridge (驻 Dev 机)" "① 每台服务器各跑本机 127.0.0.1:8290 无头 Kuma（各 Prod 本机直读）；② kuma-bridge 单独驻留在 Dev 开发机上，跨机拉取各台 Kuma 心跳并向同机 Dev 推告警。" "每机 :8290 Kuma + Dev 机本机 kuma-bridge" "Implemented"
            }

            // === L3: 全模块依赖全景 (apps / modules / packages) ===
            l3_components_container = container "Nexus 模块架构全景 (L3)" "全仓业务模块、定制扩展、控制芯核规划与底层基础包" "TypeScript Monorepo" "InternalView" {
                group "前端与应用入口 (apps/* · 按 faceMode 装配)" {
                    apps_web = component "前端 SPA" "单页路由与页面装配，严禁直接依赖业务模块，仅通过生成的 @nexus/api-client 与后端对话。" "React / Vite / TanStack Router" "Implemented"
                    apps_api = component "后端组合根" "唯一组合根 compose.ts：挂载中间件栈、按 NEXUS_FACE_MODE 过滤路由、管理优雅启停，零业务。" "Hono / OpenAPIHono / Node 24+" "Implemented"
                }
                group "Dev 与 Prod 共用底座 (两类机器均挂载 · 各自独立建库)" {
                    mod_system = component "系统信息" "Dev 机与 Prod 机各自挂载的本机健康探测 (/health)、版本信息与进程启动登记。" "modules/system (Dev & Prod 共用)" "Implemented"
                    mod_identity = component "身份与会话" "Dev 与 Prod 共用同一代码模块（各自独立落库）：Prod 用它做身份登记、企业 OIDC 单点与 auth_request 验票；Dev 用它做研发会话与 Git 令牌。" "modules/identity (Dev & Prod 共用)" "Implemented"
                    mod_projects = component "工程与裸仓" "双面共用但按面裁剪：Dev 全量挂载（建项与 Git 裸仓 /git/*）；Prod 仅挂载只读工程清单与用户组访问授权。" "modules/projects (Dev 全量 / Prod 裁剪)" "Implemented"
                    mod_event_log = component "事件日志" "Dev 机与各 Prod 机本机数据库的事件落点（events 表），同事务追加写；Dev 机的 events 表同时作为控制芯核与文献馆的游标数据源。" "modules/event-log (Dev & Prod 共用)" "Database,Implemented"
                }
                group "仅 Dev 开发机挂载模块 (NEXUS_FACE_MODE=prod 屏蔽)" {
                    mod_sessions = component "AI 会话与沙盒核心" "双通道（长保留问答会话 + 改码工作沙盒七步 CAS 合入）、可插拔适配器（OpenHands 常驻服务 / Claude Code）、6 键回执与 Skill/MCP 挂载槽位。" "modules/sessions (OpenHands / 多适配器)" "Implemented,DevFace"
                    mod_queue = component "任务队列" "任务入队（含判重键与安检）、10 秒派发器、完成检测、收场回调与工位回收。" "modules/queue" "Implemented,DevFace"
                    mod_inspection = component "安全检查" "规则层 9 类凭据同步安检闸 + 可选模型层事后问，拦截与审计密钥泄漏。" "modules/inspection" "Implemented,DevFace"
                    mod_servers = component "服务器登记" "在册服务器、组可见性、SSH/假执行器与保活探测（prod 停保活，保留只读消费）。" "modules/servers" "Implemented,DevFace"
                    mod_deploy = component "发布与回退" "工程绑定服务器、七步发布与自动回退、健康探活、合并自动发布与一键回退。" "modules/deploy" "Implemented,DevFace"
                    mod_project_docs = component "工程文档" "分片上传、工程文件管理、路径穿越防护墙与定时清扫循环。" "modules/project-docs" "Implemented,DevFace"
                    mod_app_tasks = component "托管应用投递" "按工程签发 256 位 Bearer 令牌、零读体守卫、两级原子限频与直通任务队列入队。" "modules/app-tasks" "Implemented,DevFace"
                    mod_batch_dispatch = component "多工程批量派单" "面向已登录开发者的多工程通用批量派单、逐工程可见性过滤与异常隔离逐项回报。" "modules/batch-dispatch" "Implemented,DevFace"
                    mod_preview_relay = component "服务端预览中继" "7 条控制路由 + /preview/{slug}/* 同源 HTTP/WS 反代中继、端口池单飞监管与 30m 空闲回收。" "modules/preview-relay" "Implemented,DevFace"
                }
                group "Prod 生产服务模块 (服务线上大厅、网关、热备与工单)" {
                    mod_portal = component "应用大厅与生产台" "工程应用入口元数据、用户可见上线应用聚合与生产管理台零组授权告警。" "modules/portal" "Implemented,ProdFace"
                    mod_ai_gateway = component "AI 网关" "集中式 OpenAI 兼容模型中继、能力路由表、后台探活与单事务用量账本（零他模块依赖）。" "modules/ai-gateway" "Implemented,ProdFace"
                    mod_feedback = component "意见池" "意见提交、点赞、分拣、接受入队与任务收场写回（prod 模式屏蔽 acceptFeedback）。" "modules/feedback" "Implemented"
                    mod_backup = component "生产备份编排" "工程数据手动与每日定时热备、本机 0600 注册表快照、运行账本与数据地图备份来源。" "modules/backup" "Implemented,ProdFace"
                    mod_data_map = component "数据地图" "工程数据声明、落点测量、完整性审计、权威库推导与备份汇总（不发事件）。" "modules/data-map" "Implemented,ProdFace"
                    mod_data_jobs = component "数据工单" "导入导出收件、排队、派工交接、Range 取件与暂存盘清扫（含 9 条 /api/datajobs 兼容面）。" "modules/data-jobs" "Implemented,ProdFace"
                }
                group "定制扩展 (按配置插拔)" {
                    mod_dr_extension = component "异地容灾与监控扩展" "零 SDK 腾讯云 COS Auth v5 手动容灾推云（严禁 registry）+ Uptime-Kuma 存活状态只读缓存；未配置零加载。" "modules/dr-extension" "Implemented,ProdFace"
                }
                group "规划中 · 控制芯核 (驻 Dev 机 · 名人堂可选双面)" {
                    mod_cybernetics = component "控制芯核 & 文献馆 (Cybernetics)" "EventLog 升序游标、文献馆因果案卷、版本化规则与三道跳数熔断、AI 分诊降级、系统管理员审批闸门及系统级职能 Agent 拓扑编排。" "modules/cybernetics (b-core + 系统级职能拓扑)" "Planned,DevFace"
                    mod_hall = component "名人堂 (Hall)" "独立模块：提名、数据库唯一约束真一人一票、管理员兜底裁决与 @nexus/timers 72h 定时收卷。" "modules/hall (b-core 拆分规划)" "Planned"
                }
                group "底层基础包 (packages/* · 零业务)" {
                    pkg_api_client = component "契约客户端" "由 OpenAPI 3.1 自动生成的全量类型与类型安全请求客户端，前后端唯一共享契约。" "packages/api-client" "Implemented"
                    pkg_ui_kit = component "视觉界面件" "ADR 0004 设计系统底座（四级墨色/浅深双主题）与跨页基础组件。" "packages/ui-kit" "Implemented"
                    pkg_contracts = component "共享契约 Schema" "事件名/信封 Schema 与前后端共享基础 Zod Schema，不含业务与数据访问。" "packages/contracts" "Implemented"
                    pkg_http_kit = component "HTTP 路由约定" "访问级别声明（public/user/admin）、路由绑定与统一错误形状。" "packages/http-kit" "Implemented"
                    pkg_db = component "双驱动数据库" "进程内 PGlite 与真 PostgreSQL 双驱动接入、迁移执行与共享 Db 类型。" "packages/db" "Implemented"
                    pkg_timers = component "可测定时器" "unref 真定时器与测试拨表假实现，统一承载各模块后台循环与优雅启停。" "packages/timers" "Implemented"
                    pkg_config = component "工程与架构闸" "全仓 tsconfig、lint/format 规则与 dependency-cruiser 单向依赖护栏。" "packages/config" "Implemented"
                }
            }

            // === D1: 控制芯核闭环流转节点 ===
            d1_cybernetics_container = container "控制芯核运行时闭环 (D1)" "EventLog 游标、规则熔断、分诊降级、人工审批与回执闭环" "Cybernetics Engine" "InternalView" {
                group "① 事件接入与统一总线" {
                    d1_event_sources = component "事件源与投信入口" "全平台既有模块同事务事件 + 外部机器事件 R223（256 位 Bearer）+ 七类信投信（带安检）。" "15 模块 + R223 Bearer + R246 七类信" "Implemented"
                    d1_event_log = component "EventLog 升序游标" "全平台唯一事件真相源：按 bigserial 升序游标消费，提交后非阻塞唤醒，零内存队列丢事件。" "events 表 · listAfter(cursorId)" "Database,Implemented"
                }
                group "② 规则熔断与 AI 分诊" {
                    d1_rules_breaker = component "规则引擎与三道熔断" "匹配现行规则并过三道防循环硬熔断：① 同指纹折叠窗 ② 跳数上限 hop≤3 ③ 同案卷在途闸。" "Postgres 规则版本 + 硬熔断" "Planned,DevFace"
                    d1_ai_triage = component "AI 分诊与旁路降级" "经 ai-gateway 内部能力直连绕系统代理；超时或故障标 triage_bypassed 退回确定性模板，绝不阻塞主链。" "ai-gateway 内部口 (triage/draft)" "Planned,ProdFace"
                }
                group "③ 案卷透明墙与人工审批闸门" {
                    d1_case_wall = component "文献馆归卷与判定透明墙" "文献馆（事件文献库）维护案卷状态机与因果时间线，落盘归卷判定透明墙与多维可检索事件档案。" "文献馆 cases / judgments (R244) / L4" "Planned,DevFace"
                    d1_approval_gate = component "系统管理员审批闸门 (人在环上)" "写副作用默认先产待审批卡片；系统管理员两步 ConfirmButton 审批通过/驳回（pending→executing→approved）并记真实审批人。" "R227/R228 · 两阶段抢占 + actorId" "Planned,DevFace"
                }
                group "④ 派单执行与回执闭环" {
                    d1_ai_gateway_g5 = component "AI 网关 G5 晋级/回滚" "响应 ai-gateway.health.changed 建降级卡；审批通过后回写能力路由表完成候选模型晋级或回滚。" "ai-gateway.upsertRoute" "Planned,ProdFace"
                    d1_queue_dispatch = component "任务队列派单 (queue)" "审批通过或护栏自动执行调 enqueueInternal，复用既有判重键、安检闸与 10 秒派发器。" "queue.enqueueInternal" "Implemented,DevFace"
                    d1_sessions_exec = component "会话执行 (sessions)" "由队列派发或审批通过后直接发话唤醒开发代理，在隔离沙盒内完成修复、核查或改码。" "sessions.sendMessage / 沙盒" "Implemented,DevFace"
                    d1_receipt_loop = component "6 键回执落库闭环" "代理提交严格 6 键回执，同事务发射 sessions.receipt.recorded 回到 EventLog，触发下一轮归卷/结案。" "POST /api/v1/receipts" "Implemented,DevFace"
                }
            }

            // === E1: 六大典型业务与权限事件流节点 (S1..S6) ===
            s1_flow_container = container "E1-1 工程管理员经 devpage 修改并发布软件" "典型行为 ①：工程管理员（如证书工程负责人）通过 devpage 改码、实时预览、过凭据安检并跨机七步发布至独立生产机，全链事件归档文献馆" "Behavioral Event Flow" "InternalView" {
                group "操作角色" {
                    s1_project_admin = component "工程管理员 (开发者)" "拥有该工程开发权限的工程管理员，登录 devpage 工作台对所辖工程执行修改、预览核验与版本发布。" "具体工程负责人 (如证书工程)" "Implemented,DevFace"
                }
                group "开发面中枢 (devpage · NEXUS_FACE_MODE=dev)" {
                    s1_devpage_sandbox = component "devpage 工作台与 AI 会话沙盒" "在隔离工作区沙盒内完成代码修改与验证，提交 6 键回执并发出 sessions.receipt.recorded 事件。" "apps/web + modules/sessions" "Implemented,DevFace"
                    s1_preview_git = component "服务端预览池 & Git 裸仓" "单飞拉起服务端实时预览核验界面与功能，确认无误后将变更提交合入工程 Git 裸仓。" "preview-relay + projects" "Implemented,DevFace"
                    s1_inspect_deploy = component "凭据安检闸 & 七步发布引擎" "先过 9 类敏感凭据同步安检闸；通过后按工程服务器绑定执行跨机七步发布（探活失败自动回退上一版）。" "inspection + modules/deploy" "Implemented,DevFace"
                }
                group "目标独立生产机 (prod)" {
                    s1_prod_target = component "独立生产机 (托管业务应用)" "目标独立生产业务服务器：原子切换发布目录、重启服务并通过健康检查，立即触发 data-map 发成即量。" "生产机 #1 或 #2 · /health 探活" "Implemented,ProdFace"
                }
                group "事件留痕与文献馆" {
                    s1_event_log = component "EventLog 事件日志" "按顺序记录回执、裸仓合入与 deploy.release.started / succeeded / failed 全链路事件。" "events 表 (同事务追加)" "Database,Implemented"
                    s1_literature_archive = component "文献馆 (事件文献库)" "消费发布与回执事件流，按工程与 traceId 关联归卷，沉淀为可随时检索的工程变更与发版历史档案。" "事件归卷与多维检索" "Planned"
                }
            }
            s2_flow_container = container "E1-2 系统管理员 / 工程管理员经 Prod 控制用户访问工程权限" "典型行为 ②：系统管理员（全局工程）与工程管理员（仅所辖工程）在 Prod 配置用户访问授权，实时联动 /apps 大厅与 Nginx auth_request 验票闸" "Behavioral Event Flow" "InternalView" {
                group "两级管理角色与普通用户" {
                    s2_system_admin = component "系统管理员 (全局治理)" "可在 Prod 管理全站人员名册、OIDC 安全并号、全局用户组，以及任意工程的用户访问权限。" "全站最高生产治理权" "Implemented,ProdFace"
                    s2_project_admin = component "工程管理员 (所辖工程)" "在 Prod 管理自己负责工程的用户/用户组访问白名单，决定哪些普通用户可使用该业务工程。" "所辖工程负责人 (如证书工程)" "Implemented,ProdFace"
                    s2_regular_user = component "普通用户" "登录生产机访问 /apps 应用大厅或直接打开某业务工程 URL。" "浏览器会话 (Cookie / OIDC)" "Implemented,ProdFace"
                }
                group "生产面权限治理 (Prod)" {
                    s2_prod_acl_service = component "Prod 工程访问授权与组绑定" "校验操作者权限范围（系统管理员管全局 / 工程管理员管本工程），原子更新用户组与工程可见绑定。" "identity + project_groups" "Implemented,ProdFace"
                }
                group "大厅展示与边缘鉴权拦截" {
                    s2_portal_auth_gate = component "/apps 大厅 & auth_request 验票闸" "大厅仅展示 canSee 为真的工程卡；Nginx 子请求每次实时核验会话与可见性，未授权一律回 403。" "portal + GET /api/auth/check" "Implemented,ProdFace"
                    s2_target_prod_app = component "目标工程生产应用" "仅在 auth_request 验票通过后才收到反向代理转发的请求与可信身份头。" "X-Nexus-User / X-Nexus-Role" "Implemented,ProdFace"
                }
                group "权限审计与文献馆" {
                    s2_acl_archive = component "EventLog & 文献馆审计记录" "同事务记录谁在何时授予或收回了哪个工程的访问权，在文献馆形成可检索的权限审计链。" "权限变更事件归档" "Database,Planned"
                }
            }
            s3_flow_container = container "E1-3 系统管理员 / 工程管理员经 Dev 控制工程开发与编辑权限" "典型行为 ③：系统管理员（全局工程与服务器组）与工程管理员（赋予其他用户编辑自己所辖工程的权限）两级协同赋权，统一把守会话沙盒、Git 推拉与预览发布门禁" "Behavioral Event Flow" "InternalView" {
                group "两级管理角色与获赋权协作者" {
                    s3_system_admin = component "系统管理员 (全局治理)" "在 Dev 管控全站任意工程的开发管理权、指派/变更工程管理员，以及分配各工程允许发布的目标服务器组。" "开发面最高治理角色" "Implemented,DevFace"
                    s3_project_admin = component "工程管理员 (所辖工程)" "可在 Dev 给其他已同步在册的用户赋予或收回『编辑自己所辖工程』的权限，组建本工程协作团队（严禁越界动他人工程）。" "所辖工程负责人 (如证书工程)" "Implemented,DevFace"
                    s3_collab_developer = component "获赋权用户 (协作编辑者)" "被工程管理员（或系统管理员）授予某具体工程编辑权后，即可进入 devpage 修改该工程、开预览或推拉 Git。" "devpage / Git 访问令牌" "Implemented,DevFace"
                }
                group "开发面权限治理中枢 (Dev)" {
                    s3_dev_acl_registry = component "Dev 工程编辑权与服务器组授权" "校验操作者范围（系统管理员管全局与服务器组 / 工程管理员仅可赋权自己的工程），维护工程编辑协作者清单与服务器绑定范围。" "identity + projects + 工程编辑授权" "Planned,DevFace"
                }
                group "研发与发版门禁拦截" {
                    s3_dev_action_guard = component "研发操作门禁 (会话 / Git / 预览 / 发布)" "每次开 AI 会话沙盒、git receive-pack 推送、拉起预览或触发发布前，强制核验调用者对该工程是否具有编辑/管理权限。" "sessions / git / preview / deploy 闸" "Implemented,DevFace"
                    s3_protected_project = component "目标工程沙盒、Git 裸仓与发版" "仅对系统管理员、该工程管理员及其赋权的本工程编辑者放行读写；未获权者越界访问一律回 403/404 拒绝。" "Sandbox / Git Bare / Preview" "Database,Implemented,DevFace"
                }
                group "权限审计与文献馆" {
                    s3_dev_acl_archive = component "EventLog & 文献馆审计归档" "同事务记录系统管理员或工程管理员在何时向谁赋予/收回了哪个工程的编辑权，在文献馆形成可检索治理链。" "开发编辑权变更事件归档" "Database,Planned"
                }
            }
            s4_flow_container = container "E1-4 用户自建工程自动成为该工程管理员并获权" "典型行为 ④：用户自己创建新工程时，系统初始化 Git 裸仓并自动将创建者设为该工程管理员，即时赋予本工程研发发版权、协同赋权与访问管理权" "Behavioral Event Flow" "InternalView" {
                group "创建者" {
                    s4_creator_user = component "用户 (发起创建新工程)" "填写新工程短名 slug 与名称发起创建，无需系统管理员逐个手工预先建仓配权。" "POST /api/v1/projects" "Implemented"
                }
                group "建仓与自动赋权协调 (projects)" {
                    s4_project_create_svc = component "工程创建与 Git 裸仓初始化" "校验短名并发唯一性，写入 projects 表并在本地存储初始化对应的 <slug>.git 裸仓库。" "modules/projects (唯一短名校验)" "Implemented,DevFace"
                    s4_auto_owner_grant = component "自动晋升为『该工程管理员』" "自动将创建者绑定为该新工程的工程管理员（仅对该工程生效，不会越权获得其他工程或系统管理员权限）。" "ownerId = caller.id · 作用域隔离" "Implemented"
                }
                group "即时获得的本工程两面管理员权限" {
                    s4_granted_dev_rights = component "即时获得本工程 Dev 研发与协同赋权" "立即可在 devpage 编辑、预览、发布本工程，并可赋予其他用户编辑本工程的协作权限。" "沙盒 / Git / 预览 / 发布 / 赋他人编辑权" "Implemented,DevFace"
                    s4_granted_prod_rights = component "即时获得本工程 Prod 访问控制权" "工程发布到生产机后，可直接作为该工程管理员控制哪些普通用户有权访问使用本工程。" "所辖工程用户授权与工单" "Implemented,ProdFace"
                }
                group "工程新建事件与文献馆" {
                    s4_create_archive = component "EventLog & 文献馆新建记录" "同事务发出工程创建与初始管理员绑定事件，在文献馆建立该工程从诞生起的完整生命周期档案。" "projects.project.created" "Database,Planned"
                }
            }
            s5_flow_container = container "E1-5 意见经 Prod 与 Dev 跨面流转并由系统管理员最终接收" "典型行为 ⑤：普通用户、工程管理员与系统管理员均可提意见；意见经独立 Prod 机与 Dev 中枢跨面流转汇聚，最终由系统管理员接收分拣入队" "Behavioral Event Flow" "InternalView" {
                group "提意见角色 (三类角色均可提交)" {
                    s5_all_submitters = component "普通用户 / 工程管理员 / 系统管理员" "三类角色均可在生产面大厅/应用或开发工作台中针对目标工程提交意见、点赞或追加回复。" "问题 / 建议 / 咨询 (60s 限频)" "Implemented"
                }
                group "生产面意见端 (各独立 Prod 机)" {
                    s5_prod_feedback = component "Prod 意见入口 (/my-feedback)" "各独立生产机接收用户提交的意见与追问补充，展示个人意见处理时间线（隐藏内部备注）。" "POST /api/v1/feedback (user)" "Implemented,ProdFace"
                    s5_prod_dev_bridge = component "Prod ⇄ Dev 跨面意见流转桥" "打通独立生产库与开发面中枢库：将各 Prod 机新意见与用户追问汇聚至 Dev，并将处理状态回写 Prod。" "跨机汇聚投递与状态回传" "Planned"
                }
                group "开发面意见中枢与系统管理员接收 (Dev)" {
                    s5_dev_feedback_pool = component "Dev 中枢意见池 (modules/feedback)" "全局唯一分拣池：汇总来自各 Prod 机流转及 Dev 直接提交的全部意见，同事务写 feedback.item.* 事件。" "5 态 12 转移状态机 · feedback_items" "Database,Implemented,DevFace"
                    s5_sys_admin_receiver = component "系统管理员 (最终接收与分拣)" "在 Dev 意见池统一接收全网流转过来的意见，做出最终裁决：接受派单修复、向提交人追问、驳回或记内部备注。" "接受进队列 / 追问 / 驳回 / 备注" "Implemented,DevFace"
                }
                group "队列执行、回写闭环与文献馆" {
                    s5_queue_execution = component "任务队列派单与沙盒合入 (queue)" "系统管理员点『接受』后原子入队（写意见失败自动取消孤儿任务），派发 AI 会话修复并合入提交。" "enqueueInternal (feedback:<id>)" "Implemented,DevFace"
                    s5_settle_and_archive = component "完结回写提问人 & 文献馆归档" "任务收场自动置意见为完结（附 mergeCommit）同步回 Prod 提问人可见，全链事件归档文献馆（不含敏感正文）。" "onTaskSettled + 文献馆索引" "Planned"
                }
            }
            s6_flow_container = container "E1-6 事件经文献馆处理形成可检索的事件记录" "典型行为 ⑥：全平台业务事件与监控告警写入 EventLog 后，经文献馆信息闸校验、规则标注与因果归卷，形成多维可检索的文献馆档案" "Behavioral Event Flow" "InternalView" {
                group "全平台事件源" {
                    s6_all_event_sources = component "业务模块 & 监控告警事件源" "15+ 业务模块与业务写库同事务发出的领域事件，以及自建 Kuma 告警桥与 R223 外部机器事件。" "发布 / 权限 / 意见 / 热备 / Kuma" "Implemented"
                }
                group "唯一事件真相源" {
                    s6_event_log_table = component "EventLog 升序事件日志" "只追加不篡改的统一事件表：强校验 Zod 信封、记录 source / subject / actorId / traceId。" "events 表 · bigserial 游标" "Database,Implemented"
                }
                group "文献馆处理流水线 (校验 · 标注 · 归卷)" {
                    s6_archive_info_gate = component "文献馆 · 信息闸与词表标准化" "通过升序游标 listAfter 消费新事件，核验来源词表与对象命名规范，确保入馆记录零凭据敏感词。" "信封核验 / 词表闸 / 脱敏校验" "Planned,DevFace"
                    s6_archive_correlator = component "文献馆 · 规则标注与案卷关联" "执行级别与标签标注，按 traceId、工程与因果链把离散事件自动归并进同一案卷（Case）时间线。" "确定性车道 + 因果骨架归卷" "Planned,DevFace"
                }
                group "文献馆检索库与按权查阅" {
                    s6_archive_index_db = component "文献馆可检索档案与索引库" "持久化标准化事件记录、案卷骨架时间线与判定透明墙，构建按工程/来源/人物/时间/关键词的高速索引。" "PostgreSQL 全文与多维索引" "Database,Planned"
                    s6_archive_search_ui = component "文献馆检索接口与时间线视图" "提供统一的文献馆检索界面：支持关键词检索、时间轴回放、同案卷事件跳转与决策出处追溯。" "多维过滤 / 案卷下钻 / L4 溯源" "Planned"
                    s6_archive_readers = component "系统管理员 / 工程管理员 (查阅)" "系统管理员检索全平台治理与故障演进史；工程管理员按权限检索所辖工程的发版、工单与告警记录。" "系统管理员查全站 · 工程管理员查本工程" "Implemented"
                }
            }
            s7_flow_container = container "E1-7 Kuma 每机探测、本机直读与跨机告警事件流" "典型行为 ⑦：每台服务器本机 :8290 无头 Kuma 探活并供本机 Prod 直读；单独驻留在 Dev 开发机上的 kuma-bridge 跨机拉取状态，经同机回环推告警入芯核与文献馆" "Behavioral Event Flow" "InternalView" {
                group "各 Prod 生产机本机闭环 (每台 Prod 机各驻 :8290)" {
                    s7_prod_hosted_apps = component "本机托管业务应用 & 平台服务" "运行在某台 Prod 生产机本机的各工程线上业务应用与网关，暴露轻量健康探活端点。" "各工程线上进程 · HTTP /health" "Implemented,ProdFace"
                    s7_local_kuma_sensor = component "本机无头 Kuma 传感器 (:8290)" "每台服务器在 127.0.0.1:8290 独立运行一份无头 Kuma 传感器，本机回环探活，不依赖外网或跨机隧道。" "uptime-kuma.service (每机一份)" "Implemented"
                    s7_prod_uptime_panel = component "本机 Prod 状态缓存与存活面板" "本机 Nexus prod 经 127.0.0.1:8290 零隧道只读拉取状态快照；哪怕跨网断线，本机生产面板仍照常显示灯号。" "dr-extension (TTL 缓存 + 陈旧兜底)" "Implemented,ProdFace"
                }
                group "驻 Dev 开发中枢机 · kuma-bridge 监控桥" {
                    s7_dev_kuma_bridge = component "kuma-bridge 多机监控桥 (驻 Dev 开发机)" "只运行在 Dev 开发中枢机上（不放在 Prod 机上，防止 Prod 整机宕机时无人报警）：定时跨机拉取各台 Prod 的 Kuma 心跳并合并整机离线告警。" "驻 Dev 机本机 · 跨机拉取 + 故障合并" "Implemented,DevFace"
                }
                group "驻 Dev 开发中枢机 · 控制芯核与文献馆" {
                    s7_r223_archive = component "事件入口 (R223) & 文献馆归卷" "与 kuma-bridge 同驻 Dev 开发机：接收同机回环推来的离线告警写入 EventLog，经文献馆词表校验与因果归卷生成可检索档案。" "驻 Dev 机 · POST /api/event → 文献馆" "Database,Planned,DevFace"
                    s7_core_triage = component "控制芯核防风暴分诊与派单" "消费服务掉线与整机离线事件：做同源防抖熔断，生成排障摘要与待审批处置建议（不擅自盲目重启生产机）。" "驻 Dev 机 · modules/cybernetics" "Planned,DevFace"
                }
                group "两级管理员感知与处置" {
                    s7_two_tier_admins = component "系统管理员 & 所辖工程管理员" "系统管理员接收整机离线与全局告警并决定恢复动作；工程管理员关注所辖工程可用性并检索文献馆故障记录。" "告警感知 / 审批处置 / 文献馆检索" "Implemented"
                }
            }
            s8_flow_container = container "E1-8 系统管理员基于控制芯核的全平台治理闭环" "典型行为 ⑧：系统管理员配置治理规则与熔断条件，控制芯核汇聚全站信号归卷并由 AI 生成处置建议；写操作经管理员查看 /why 溯源后审批执行，回执自动核销入文献馆复盘" "Behavioral Event Flow" "InternalView" {
                group "全平台运行信号源 (Prod & Dev)" {
                    s8_prod_signals = component "多机 Prod 信号 (流转意见 / Kuma 告警)" "来自各台生产机的用户与管理员意见反馈，以及多机监控桥捕获的服务掉线与整机离线告警。" "跨面意见汇入 · Kuma 掉线与整机离线告警" "Implemented,ProdFace"
                    s8_dev_runtime_signals = component "Dev 信号 (安检告警 / 网关健康 / 受阻回执)" "来自开发面的安全安检命中告警、上游 AI 模型健康异动、发布失败以及 AI 会话上报的受阻需确认回执。" "inspection · ai-gateway · receipts" "Implemented,DevFace"
                }
                group "控制芯核感知、归卷与分诊中枢" {
                    s8_eventlog_case_ledger = component "EventLog 总线 & 文献馆因果案卷" "全平台事件唯一真相源：文献馆过信息闸按主机/工程/因果链自动归并进案卷（Cases），消除碎片刷屏并提供 L4 全链溯源。" "升序游标摄入 · 同源归卷 · /why 溯源" "Database,Planned,DevFace"
                    s8_rules_triage_engine = component "版本化规则引擎 + 三道熔断 + AI 分诊" "先过指纹折叠/跳数上限/同卷在途三道硬熔断，再匹配现行规则版本并调 AI 分诊（故障自动旁路降级）生成结构化治理建议单。" "Postgres 规则表 · 防循环熔断 · AI 生成建议" "Planned,DevFace"
                }
                group "系统管理员控制中心管理台" {
                    s8_system_admin_governor = component "系统管理员 (全平台治理)" "人始终在环上：平时维护版本化治理规则与自动/人工边界；查看案卷状态与 /why 因果溯源，对治理建议单做批准或驳回。" "配置规则 · 查看溯源 · 审批决策" "Implemented,DevFace"
                    s8_human_approval_gate = component "治理建议单与人工审批闸门" "所有带写副作用动作默认停靠审批闸门：两阶段条件更新防并发重放，强制记录真实审批人 actorId 与规则版本。" "pending → executing → approved/rejected" "Planned,DevFace"
                }
                group "受控执行与回执核销闭环" {
                    s8_controlled_actuators = component "受控执行面 (队列 / AI 会话 / 模型路由)" "按获批指令（或低风险白名单规则）调用各执行模块：将修复任务派入工程队列、唤醒 AI 编码会话、切换/回滚模型路由或并卷结案。" "enqueueInternal · sendMessage · upsertRoute" "Implemented"
                    s8_receipt_settlement = component "执行回执核销 & 文献馆治理档案" "执行产生的完工回执与状态变更自动回流核销对应案卷，在文献馆沉淀『信号 → 规则版本 → 管理员审批 → 回执结果』完整记录。" "完工回执自动核销案卷 · 历史可检索" "Database,Planned,DevFace"
                }
            }
        }

        // L1 系统上下文关系
        project_admin -> nexus_platform "研发 / Git / 预览 / 发布" "HTTPS / SSE / Git Smart HTTP" "SyncFlow"
        regular_user -> nexus_platform "使用托管应用与提交意见" "HTTPS / Cookie Session" "SyncFlow"
        system_admin -> nexus_platform "运维治理与人工审批闸门" "HTTPS / Admin 权限域" "SyncFlow"
        enterprise_oidc -> nexus_platform "OIDC 授权回调与身份校验" "OIDC / OAuth 2.0 PKCE" "ExternalFlow"
        uptime_kuma -> nexus_platform "监控桥推送宕机告警 (R223)" "HTTPS POST /api/event · Bearer" "PlannedFlow"
        nexus_platform -> uptime_kuma "只读拉取状态页 TTL 缓存" "HTTPS GET Status Page (绕代理)" "ExternalFlow"
        external_event_sources -> nexus_platform "外部机器事件入库 (R223)" "HTTPS Bearer + 幂等键" "PlannedFlow"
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
        external_event_sources -> edge_nginx "POST /api/event 脚本事件" "HTTPS Bearer (R223)" "PlannedFlow"
        edge_nginx -> hosted_apps_runtime "auth_request 鉴权反代托管应用" "HTTP Reverse Proxy (X-Nexus-User/Role)" "SyncFlow"
        edge_nginx -> prod_api_server "分流生产治理 (/api 鉴权与业务)" "HTTP / Cookie" "SyncFlow"
        edge_nginx -> dev_api_server "分流研发面 (/dev · /git · 预览)" "HTTP / SSE / WS" "SyncFlow"
        prod_api_server -> prod_db_storage "生产事务 / EventLog / 0600 快照" "Drizzle SQL / Async fs" "SyncFlow"
        dev_api_server -> preview_runtime "单飞起停预览池与沙盒" "127.0.0.1:<port> / spawn" "SyncFlow"
        dev_api_server -> dev_db_storage "开发库事务与 Git 裸仓读写" "Drizzle SQL / git" "SyncFlow"
        prod_api_server -> hosted_apps_runtime "定时热备拉取 / 数据测量 / 工单" "SSH / SFTP / HTTP" "SyncFlow"
        hosted_apps_runtime -> prod_api_server "回调 AI 网关与数据工单" "Bearer / Cookie" "SyncFlow"
        uptime_kuma_runtime -> hosted_apps_runtime "主动探测托管应用存活" "HTTP / TCP Health Probe" "SyncFlow"
        prod_api_server -> uptime_kuma_runtime "只读拉取状态页 TTL 缓存" "HTTP GET Status Page" "SyncFlow"
        uptime_kuma_runtime -> dev_api_server "告警桥推送宕机事件 (R223)" "POST /api/event · Bearer" "PlannedFlow"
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
        mod_projects -> mod_identity "groupExists 校验组存在" "只读出口" "SyncFlow"
        mod_projects -> mod_sessions "删工程前查活跃会话" "deletionChecks" "SyncFlow"
        mod_projects -> mod_deploy "删工程前查在途发布" "deletionChecks" "SyncFlow"
        mod_projects -> mod_queue "删工程前查排队任务" "deletionChecks" "SyncFlow"
        mod_sessions -> mod_projects "canSee / list / repoPath" "只读出口" "SyncFlow"
        mod_sessions -> mod_inspection "消息同步安检与事后问" "inspect / review" "SyncFlow"
        mod_sessions -> mod_deploy "onMerged 唤醒自动发布" "组合根回调" "SyncFlow"
        mod_inspection -> mod_sessions "appendSystemEntry 追加告警" "组合根闭包" "SyncFlow"
        mod_queue -> mod_sessions "拉起会话 / 发话 / 查态" "单向出口" "SyncFlow"
        mod_queue -> mod_projects "canSee 工程可见性" "只读出口" "SyncFlow"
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
        mod_deploy -> mod_projects "canSee / 裸仓只读检出" "GitRunner" "SyncFlow"
        mod_deploy -> mod_data_jobs "预检查在跑数据工单数" "runningCount" "SyncFlow"
        mod_deploy -> mod_data_map "onReleaseSucceeded 发成即量" "组合根回调" "SyncFlow"
        mod_project_docs -> mod_projects "canSee 文档权限校验" "只读出口" "SyncFlow"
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
        mod_portal -> mod_projects "工程清单与零组覆盖告警" "只读出口" "SyncFlow"
        mod_portal -> mod_deploy "上线绑定与目标状态" "只读出口" "SyncFlow"
        mod_portal -> mod_servers "factsOf 只读服务器信息" "只读出口" "SyncFlow"
        mod_preview_relay -> mod_projects "canSee / bySlug / FK CASCADE" "只读出口 + 外键" "SyncFlow"
        mod_preview_relay -> mod_sessions "归档解包与沙盒只读快照" "sandboxSnapshot" "SyncFlow"
        mod_dr_extension -> mod_backup "listLatestRetainedArtifacts (排除 registry)" "只读出口" "SyncFlow"
        mod_dr_extension -> mod_servers "executor.download 流式拉取产物" "SSH Download" "SyncFlow"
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
        mod_cybernetics -> mod_event_log "升序游标 listAfter(id) + 唤醒消费" "EventLog Cursor" "PlannedFlow"
        mod_cybernetics -> mod_sessions "读回执详情 & 派单发话 sendMessage" "组合根窄端口" "PlannedFlow"
        mod_cybernetics -> mod_queue "规则派单 / 审批执行 enqueueInternal" "组合根窄端口" "PlannedFlow"
        mod_cybernetics -> mod_ai_gateway "内部能力分诊 & G5 审批回写 upsertRoute" "内部能力口" "PlannedFlow"
        mod_cybernetics -> mod_inspection "投信与起草文本同步安检 inspect" "Sync Guard" "PlannedFlow"
        mod_cybernetics -> mod_projects "校验工程存在性与归属" "只读出口" "PlannedFlow"
        mod_hall -> mod_event_log "提名 / 一人一票 / 72h 收卷事件" "EventLog.emit" "PlannedFlow"

        // D1 控制芯核闭环流转关系
        d1_event_sources -> d1_event_log "同事务写 / R223" "SQL TX / Bearer" "EventFlow"
        d1_event_log -> d1_rules_breaker "升序游标 + 唤醒" "listAfter(id)" "EventFlow"
        d1_rules_breaker -> d1_ai_triage "过三道熔断调分诊" "triage / draft" "PlannedFlow"
        d1_ai_triage -> d1_case_wall "分诊结论 / 超时旁路" "triage_bypassed" "PlannedFlow"
        d1_case_wall -> d1_approval_gate "归卷留痕并产审批卡" "pending card" "PlannedFlow"
        d1_approval_gate -> d1_queue_dispatch "批准：任务入队" "enqueueInternal" "SyncFlow"
        d1_approval_gate -> d1_sessions_exec "批准：直接发话" "sendMessage" "SyncFlow"
        d1_approval_gate -> d1_ai_gateway_g5 "批准：G5 路由晋级" "upsertRoute" "PlannedFlow"
        d1_queue_dispatch -> d1_sessions_exec "10s 派发唤醒代理" "Queue → Sessions" "SyncFlow"
        d1_sessions_exec -> d1_receipt_loop "收工提交 6 键回执" "POST /api/v1/receipts" "SyncFlow"
        d1_receipt_loop -> d1_event_log "sessions.receipt.recorded 闭环" "EventLog 同事务" "EventFlow"

        // E1-1 工程管理员经 devpage 修改并发布软件 关系
        s1_project_admin -> s1_devpage_sandbox "登录 devpage 在沙盒改码" "HTTPS / SSE" "SyncFlow"
        s1_devpage_sandbox -> s1_preview_git "实时预览核验并合入 Git 裸仓" "preview-relay / git" "SyncFlow"
        s1_preview_git -> s1_inspect_deploy "触发发版 · 先过凭据安检闸" "inspect → deploy" "SyncFlow"
        s1_inspect_deploy -> s1_prod_target "跨机 SSH 七步发布与健康探活" "SSH / SFTP / Health" "SyncFlow"
        s1_inspect_deploy -> s1_event_log "同事务写 deploy.release.* 事件" "EventLog.emit" "EventFlow"
        s1_event_log -> s1_literature_archive "文献馆归卷形成可检索发版记录" "listAfter 游标归档" "PlannedFlow"

        // E1-2 系统管理员 / 工程管理员经 Prod 控制用户访问工程权限 关系
        s2_system_admin -> s2_prod_acl_service "管控全局用户组与任意工程访问权" "Prod 管理台" "SyncFlow"
        s2_project_admin -> s2_prod_acl_service "授予/收回所辖工程的用户访问权" "工程级授权" "SyncFlow"
        s2_prod_acl_service -> s2_acl_archive "同事务落库并归档授权审计事件" "EventLog → 文献馆" "EventFlow"
        s2_regular_user -> s2_portal_auth_gate "普通用户访问 /apps 大厅或工程应用" "HTTPS Cookie" "SyncFlow"
        s2_portal_auth_gate -> s2_prod_acl_service "实时校验该用户对目标工程可见性" "projects.canSee" "SyncFlow"
        s2_portal_auth_gate -> s2_target_prod_app "有权则注入身份头放行 (无权 403)" "auth_request 200/403" "SyncFlow"

        // E1-3 系统管理员 / 工程管理员经 Dev 控制工程开发与编辑权限 关系
        s3_system_admin -> s3_dev_acl_registry "管控全局工程开发权与服务器组" "全局 Dev 治理" "SyncFlow"
        s3_project_admin -> s3_dev_acl_registry "赋予/收回他人编辑本工程权限" "本工程协同赋权" "PlannedFlow"
        s3_dev_acl_registry -> s3_dev_acl_archive "同事务落库并归档编辑权变更事件" "EventLog → 文献馆" "EventFlow"
        s3_collab_developer -> s3_dev_action_guard "获赋权用户编辑该工程 / 预览 / 推 Git" "Cookie / Git Token" "SyncFlow"
        s3_dev_action_guard -> s3_dev_acl_registry "实时核验调用者对该工程的编辑权限" "工程级编辑权校验" "SyncFlow"
        s3_dev_action_guard -> s3_protected_project "有权则放行编辑与研发 (越界回 403)" "200 / 403" "SyncFlow"

        // E1-4 用户自建工程自动成为该工程管理员并获权 关系
        s4_creator_user -> s4_project_create_svc "提交新建工程请求 (slug + 标题)" "POST /api/v1/projects" "SyncFlow"
        s4_project_create_svc -> s4_auto_owner_grant "建表 + 建裸仓 + 绑定创建者为工程管理员" "原子建仓赋权" "SyncFlow"
        s4_project_create_svc -> s4_create_archive "同事务发 projects.project.created 入馆" "EventLog → 文献馆" "EventFlow"
        s4_auto_owner_grant -> s4_granted_dev_rights "激活本工程 Dev 改码/预览/发版权" "工程级开发权限" "SyncFlow"
        s4_auto_owner_grant -> s4_granted_prod_rights "激活本工程 Prod 用户访问管控权" "工程级访问管理" "SyncFlow"

        // E1-5 意见经 Prod 与 Dev 跨面流转并由系统管理员最终接收 关系
        s5_all_submitters -> s5_prod_feedback "在 Prod 应用/大厅提交工程意见" "POST /api/v1/feedback" "SyncFlow"
        s5_all_submitters -> s5_dev_feedback_pool "或在 Dev 工作台直提意见汇入同池" "Dev 同源提交" "SyncFlow"
        s5_prod_feedback -> s5_prod_dev_bridge "独立 Prod 机新意见触发跨面流转" "Prod → Bridge" "PlannedFlow"
        s5_prod_dev_bridge -> s5_dev_feedback_pool "跨面汇入 Dev 中枢意见池并发事件" "feedback.item.created" "PlannedFlow"
        s5_dev_feedback_pool -> s5_sys_admin_receiver "系统管理员集中接收待分拣意见" "GET /api/v1/feedback" "SyncFlow"
        s5_sys_admin_receiver -> s5_queue_execution "系统管理员接收裁决：接受并原子入队" "POST .../accept" "SyncFlow"
        s5_queue_execution -> s5_settle_and_archive "任务收场置完结并沉淀入文献馆" "feedback.item.completed" "EventFlow"
        s5_settle_and_archive -> s5_prod_feedback "回写 Prod 端通知提问人处理结果" "时间线状态同步" "PlannedFlow"

        // E1-6 事件经文献馆处理形成可检索的事件记录 关系
        s6_all_event_sources -> s6_event_log_table "业务同事务 emit 与监控事件入库" "EventLog.emit / R223" "EventFlow"
        s6_event_log_table -> s6_archive_info_gate "升序游标 listAfter 零遗漏摄入" "Cursor Poll + Wakeup" "PlannedFlow"
        s6_archive_info_gate -> s6_archive_correlator "过信息闸与词表规范化处理" "Schema & Vocab Gate" "PlannedFlow"
        s6_archive_correlator -> s6_archive_index_db "规则打标、因果归卷并写入检索索引" "Case Correlation + Index" "PlannedFlow"
        s6_archive_index_db -> s6_archive_search_ui "生成可检索事件记录与案卷时间线" "Indexed Query" "PlannedFlow"
        s6_archive_search_ui -> s6_archive_readers "按全局或所辖工程多维检索事件史" "文献馆 Web 视图" "SyncFlow"

        // E1-7 Kuma 每机探测、本机直读与跨机告警事件流 关系
        s7_local_kuma_sensor -> s7_prod_hosted_apps "本机回环高频探活 (/health)" "127.0.0.1 HTTP/TCP" "SyncFlow"
        s7_local_kuma_sensor -> s7_prod_uptime_panel "本机 Prod 零隧道直读状态灯号" "127.0.0.1:8290 TTL 缓存" "SyncFlow"
        s7_local_kuma_sensor -> s7_dev_kuma_bridge "Dev 机跨机拉取各 Prod 心跳" "单跳隧道 / HTTPS" "EventFlow"
        s7_dev_kuma_bridge -> s7_r223_archive "Dev 同机回环推入离线告警 (R223)" "127.0.0.1 POST /api/event" "PlannedFlow"
        s7_r223_archive -> s7_core_triage "文献馆因果归卷 · 游标唤醒芯核" "EventLog 游标 + 案卷归档" "PlannedFlow"
        s7_core_triage -> s7_two_tier_admins "防风暴熔断后推告警与处置建议" "告警通知 / 人工审批" "PlannedFlow"
        s7_r223_archive -> s7_two_tier_admins "在文献馆检索宕机与恢复案卷" "文献馆多维检索" "PlannedFlow"

        // E1-8 系统管理员基于控制芯核的全平台治理闭环 关系
        s8_system_admin_governor -> s8_rules_triage_engine "配置版本化治理规则与熔断条件" "PUT /api/rules (可回滚)" "PlannedFlow"
        s8_prod_signals -> s8_eventlog_case_ledger "汇入跨面意见与 Kuma 离线告警" "跨面桥 / R223" "EventFlow"
        s8_dev_runtime_signals -> s8_eventlog_case_ledger "汇入安检告警、网关异动与受阻回执" "EventLog.emit" "EventFlow"
        s8_eventlog_case_ledger -> s8_rules_triage_engine "同源归并案卷 · 过熔断与 AI 分诊" "游标唤醒 + 分诊降级" "PlannedFlow"
        s8_rules_triage_engine -> s8_human_approval_gate "生成待批治理建议单 (低风险按规直派)" "附规则与分诊依据" "PlannedFlow"
        s8_eventlog_case_ledger -> s8_system_admin_governor "展示案卷总账与 /why 全链因果溯源" "控制中心溯源视图" "PlannedFlow"
        s8_system_admin_governor -> s8_human_approval_gate "系统管理员批准 / 驳回 (记 actorId)" "POST /cards/{id}/decide" "PlannedFlow"
        s8_human_approval_gate -> s8_controlled_actuators "原子抢占派单：入队列 / 唤醒会话 / 切路由" "两阶段受控执行" "PlannedFlow"
        s8_controlled_actuators -> s8_receipt_settlement "完工回执自动核销案卷并归档文献馆" "sessions.receipt → 结案" "EventFlow"
        s8_receipt_settlement -> s8_system_admin_governor "查看处理结果复盘 · 优化下一版规则" "文献馆治理复盘" "PlannedFlow"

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
                deploy_dev_api = infrastructureNode "开发面 API 引擎 (dev) + 隧道客户端" "真正的开发专机：无公网域名，在左 2 公网机 ① 开 SSH -R 隧道帮忙接入；统一向两台生产机发版并承载控制芯核与文献馆。" "NEXUS_FACE_MODE=dev + tunnel.ts" "Implemented,DevFace"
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
            deploy_dev_kuma_bridge -> deploy_dev_api "监控桥聚合状态变化推事件 (R223)" "POST /api/event · Bearer" "PlannedFlow"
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
                target_dev_terminal = infrastructureNode "工程管理员 & 系统管理员 (研发台 / Git)" "直连公网 Dev 专机域名改码、预览、推拉 Git 与审批发布；亦可从 Prod 凭已同步的用户名单签发单点换票免密进入 devpage。" "浏览器 devpage / Git CLI" "Implemented,DevFace"
                target_prod_browser = infrastructureNode "普通用户 / 两级管理员 (访问 Prod)" "访问纯粹 Prod 生产专机：公网环境走本地账号口令登录（无企业单点），企业内网环境走企业 OIDC 单点登录；进入 /apps 大厅、线上应用、权限管控与提意见。" "公网口令登录 / 内网企业单点" "Implemented,ProdFace"
                target_enterprise_oidc = infrastructureNode "企业内网 OIDC 身份中心 (仅内网启用)" "企业域内统一认证中心：仅当该台 Prod 部署于企业内网并配齐 OIDC_* 时启用单点登录与首登建号（公网 Prod 不启用）。" "OIDC / OAuth 2.0 PKCE" "External,Implemented,ProdFace"
            }
            deploymentNode "左2 · 纯粹 Prod 生产专机（公网免单点 / 内网接企业单点 · 可扩 N 台）" "" "Deployment Zone" {
                target_prod_core = infrastructureNode "生产网关 + Nexus 生产面实例 (prod + 独立库)" "100% 纯粹生产专机核心（0 开发代理、0 跳板）：公网机走口令登录、内网机接企业单点；负责 auth_request 验票、/apps 大厅、AI 网关、热备，并将用户名单（不含口令）与意见同步至公网 Dev 机。" "Nginx 443 + NEXUS_FACE_MODE=prod" "Implemented,ProdFace"
                target_prod_apps = infrastructureNode "本机托管业务应用群 (线上生产服务与库)" "宿住在生产专机本机的线上业务应用：统一由本机 Nginx auth_request 向本机 prod 单点验票放行（注入 X-Nexus-User/Role），本机定时热备。" "各工程生产进程与业务库" "Implemented,ProdFace"
                target_prod_kuma = infrastructureNode "本机 Kuma 传感器 (127.0.0.1:8290)" "『每机一份』生产专机无头传感器：探测本机各生产服务存活，供本机 prod 零隧道直读，并供公网 Dev 监控桥拉取心跳。" "uptime-kuma.service (每机一份)" "Implemented"
            }
            deploymentNode "左3 · 纯粹公网 Dev 中枢专机（独立公网域名 · 0 生产业务载荷）" "" "Deployment Zone" {
                target_dev_runtime = infrastructureNode "常驻 OpenHands 引擎 + 预览池 + 开发库/裸仓" "单实例常驻 OpenHands Agent Server（毫秒级唤醒长保留问答与沙盒工位，预留统一 Skill/MCP 网关）、实时预览池、Git 裸仓与开发库全部在本机闭环。" "单实例 OpenHands Server / 预览池 / Git 裸仓" "Database,Implemented,DevFace"
                target_dev_core = infrastructureNode "公网 Dev 网关 & 开发面 API 中枢" "纯粹公网开发中枢：自带域名与算力，0 生产载荷；接收各 Prod 同步来的在册用户名单（物化无口令在场行，支撑跨面单点票与工程管理员授权）与意见；单跳发版并承载控制芯核/文献馆。" "独立公网域名 Nginx + NEXUS_FACE_MODE=dev" "Planned,DevFace"
                target_dev_kuma_bridge = infrastructureNode "本机 Kuma (:8290) + kuma-bridge (驻公网 Dev 专机)" "与控制芯核同驻公网 Dev 专机本机：本机 Kuma 探测 Dev 自身；kuma-bridge 跨机拉取各台 Prod 机的 Kuma 心跳，同机 127.0.0.1 回环把离线告警推入芯核。" "驻公网 Dev 专机本机：Kuma + kuma-bridge" "Implemented"
            }
            deploymentNode "左4 · 边界外纯外部第三方云服务" "" "Deployment Zone" {
                target_cloud_ai = infrastructureNode "上游 AI 模型服务 (纯外部 API)" "外部大模型推理 API：同时支撑左 3 公网 Dev 专机的 AI 编码/安检/分诊，以及左 2 各 Prod 专机的生产 AI 网关中继。" "OpenAI Compatible SSE (绕代理)" "External,Implemented"
                target_cloud_cos = infrastructureNode "云对象存储 COS (共桶分主机前缀容灾)" "第三方公有云容灾桶：左 2 各台纯粹 Prod 生产专机各自独立将热备推入同一容灾桶的不同主机前缀目录。" "HTTPS / COS Auth v5 (绕代理)" "External,Implemented,ProdFace"
            }

            // L2-D 期望多机部署架构 (纯粹公网 Dev 专机 + 纯粹 Prod 服务器群) 连接关系
            target_dev_terminal -> target_dev_core "公网直连研发台 / Git (或单点票进入)" "HTTPS 443 直连" "PlannedFlow"
            target_prod_browser -> target_prod_core "公网口令登录 / 内网单点访问" "HTTPS 443" "SyncFlow"
            target_enterprise_oidc -> target_prod_core "仅内网 Prod 启用 OIDC 单点回调" "OIDC PKCE (按需启用)" "ExternalFlow"
            target_prod_core -> target_prod_apps "auth_request 单点验票 · 本机热备" "127.0.0.1 / fs" "SyncFlow"
            target_prod_apps -> target_prod_kuma "本机 Kuma 探测与零隧道直读" "127.0.0.1:8290" "SyncFlow"
            target_dev_core -> target_dev_runtime "本机起停预览与沙盒 · 读写开发库/裸仓" "127.0.0.1 / git / Drizzle" "SyncFlow"
            target_dev_kuma_bridge -> target_dev_core "多机监控桥聚合状态变化推芯核 (R223)" "127.0.0.1 POST /api/event" "PlannedFlow"
            target_prod_core -> target_dev_core "同步用户名单(无口令) · 发单点票" "Prod→Dev 名册同步 / 换票" "PlannedFlow"
            target_prod_core -> target_dev_core "用户意见跨面上报与完结状态回写" "HTTPS 跨面意见桥" "PlannedFlow"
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

        dynamic d1_cybernetics_container "D1_CyberneticsLoop" "D1 控制芯核闭环流转" {
            d1_event_sources -> d1_event_log "同事务写 / R223"
            d1_event_log -> d1_rules_breaker "升序游标 + 唤醒"
            d1_rules_breaker -> d1_ai_triage "过三道熔断调分诊"
            d1_ai_triage -> d1_case_wall "分诊结论 / 超时旁路"
            d1_case_wall -> d1_approval_gate "归卷留痕并产审批卡"
            d1_approval_gate -> d1_queue_dispatch "批准：任务入队"
            d1_approval_gate -> d1_sessions_exec "批准：直接发话"
            d1_approval_gate -> d1_ai_gateway_g5 "批准：G5 路由晋级"
            d1_queue_dispatch -> d1_sessions_exec "10s 派发唤醒代理"
            d1_sessions_exec -> d1_receipt_loop "收工提交 6 键回执"
            d1_receipt_loop -> d1_event_log "sessions.receipt.recorded 闭环"
            autoLayout lr
        }

        dynamic s1_flow_container "E1_1_ModifyPublish" "E1-1 工程管理员经 devpage 修改并发布软件" {
            s1_project_admin -> s1_devpage_sandbox "登录 devpage 在沙盒改码"
            s1_devpage_sandbox -> s1_preview_git "实时预览核验并合入 Git 裸仓"
            s1_preview_git -> s1_inspect_deploy "触发发版 · 先过凭据安检闸"
            s1_inspect_deploy -> s1_prod_target "跨机 SSH 七步发布与健康探活"
            s1_inspect_deploy -> s1_event_log "同事务写 deploy.release.* 事件"
            s1_event_log -> s1_literature_archive "文献馆归卷形成可检索发版记录"
            autoLayout lr
        }

        dynamic s2_flow_container "E1_2_ProdAccessControl" "E1-2 系统管理员 / 工程管理员经 Prod 控制用户访问工程权限" {
            s2_system_admin -> s2_prod_acl_service "管控全局用户组与任意工程访问权"
            s2_project_admin -> s2_prod_acl_service "授予/收回所辖工程的用户访问权"
            s2_prod_acl_service -> s2_acl_archive "同事务落库并归档授权审计事件"
            s2_regular_user -> s2_portal_auth_gate "普通用户访问 /apps 大厅或工程应用"
            s2_portal_auth_gate -> s2_prod_acl_service "实时校验该用户对目标工程可见性"
            s2_portal_auth_gate -> s2_target_prod_app "有权则注入身份头放行 (无权 403)"
            autoLayout lr
        }

        dynamic s3_flow_container "E1_3_DevPermissionControl" "E1-3 系统管理员 / 工程管理员经 Dev 控制工程开发与编辑权限" {
            s3_system_admin -> s3_dev_acl_registry "管控全局工程开发权与服务器组"
            s3_project_admin -> s3_dev_acl_registry "赋予/收回他人编辑本工程权限"
            s3_dev_acl_registry -> s3_dev_acl_archive "同事务落库并归档编辑权变更事件"
            s3_collab_developer -> s3_dev_action_guard "获赋权用户编辑该工程 / 预览 / 推 Git"
            s3_dev_action_guard -> s3_dev_acl_registry "实时核验调用者对该工程的编辑权限"
            s3_dev_action_guard -> s3_protected_project "有权则放行编辑与研发 (越界回 403)"
            autoLayout lr
        }

        dynamic s4_flow_container "E1_4_SelfCreateProject" "E1-4 用户自建工程自动成为该工程管理员并获权" {
            s4_creator_user -> s4_project_create_svc "提交新建工程请求 (slug + 标题)"
            s4_project_create_svc -> s4_auto_owner_grant "建表 + 建裸仓 + 绑定创建者为工程管理员"
            s4_project_create_svc -> s4_create_archive "同事务发 projects.project.created 入馆"
            s4_auto_owner_grant -> s4_granted_dev_rights "激活本工程 Dev 改码/预览/发版权"
            s4_auto_owner_grant -> s4_granted_prod_rights "激活本工程 Prod 用户访问管控权"
            autoLayout lr
        }

        dynamic s5_flow_container "E1_5_CrossFaceFeedback" "E1-5 意见经 Prod 与 Dev 跨面流转并由系统管理员最终接收" {
            s5_all_submitters -> s5_prod_feedback "在 Prod 应用/大厅提交工程意见"
            s5_all_submitters -> s5_dev_feedback_pool "或在 Dev 工作台直提意见汇入同池"
            s5_prod_feedback -> s5_prod_dev_bridge "独立 Prod 机新意见触发跨面流转"
            s5_prod_dev_bridge -> s5_dev_feedback_pool "跨面汇入 Dev 中枢意见池并发事件"
            s5_dev_feedback_pool -> s5_sys_admin_receiver "系统管理员集中接收待分拣意见"
            s5_sys_admin_receiver -> s5_queue_execution "系统管理员接收裁决：接受并原子入队"
            s5_queue_execution -> s5_settle_and_archive "任务收场置完结并沉淀入文献馆"
            s5_settle_and_archive -> s5_prod_feedback "回写 Prod 端通知提问人处理结果"
            autoLayout lr
        }

        dynamic s6_flow_container "E1_6_ArchiveSearch" "E1-6 事件经文献馆处理形成可检索的事件记录" {
            s6_all_event_sources -> s6_event_log_table "业务同事务 emit 与监控事件入库"
            s6_event_log_table -> s6_archive_info_gate "升序游标 listAfter 零遗漏摄入"
            s6_archive_info_gate -> s6_archive_correlator "过信息闸与词表规范化处理"
            s6_archive_correlator -> s6_archive_index_db "规则打标、因果归卷并写入检索索引"
            s6_archive_index_db -> s6_archive_search_ui "生成可检索事件记录与案卷时间线"
            s6_archive_search_ui -> s6_archive_readers "按全局或所辖工程多维检索事件史"
            autoLayout lr
        }

        dynamic s7_flow_container "E1_7_KumaMonitoringFlow" "E1-7 Kuma 每机探测、本机直读与跨机告警事件流" {
            s7_local_kuma_sensor -> s7_prod_hosted_apps "本机回环高频探活 (/health)"
            s7_local_kuma_sensor -> s7_prod_uptime_panel "本机 Prod 零隧道直读状态灯号"
            s7_local_kuma_sensor -> s7_dev_kuma_bridge "Dev 机跨机拉取各 Prod 心跳"
            s7_dev_kuma_bridge -> s7_r223_archive "Dev 同机回环推入离线告警 (R223)"
            s7_r223_archive -> s7_core_triage "文献馆因果归卷 · 游标唤醒芯核"
            s7_core_triage -> s7_two_tier_admins "防风暴熔断后推告警与处置建议"
            s7_r223_archive -> s7_two_tier_admins "在文献馆检索宕机与恢复案卷"
            autoLayout lr
        }

        dynamic s8_flow_container "E1_8_SysAdminCoreGovernance" "E1-8 系统管理员基于控制芯核的全平台治理闭环" {
            s8_system_admin_governor -> s8_rules_triage_engine "配置版本化治理规则与熔断条件"
            s8_prod_signals -> s8_eventlog_case_ledger "汇入跨面意见与 Kuma 离线告警"
            s8_dev_runtime_signals -> s8_eventlog_case_ledger "汇入安检告警、网关异动与受阻回执"
            s8_eventlog_case_ledger -> s8_rules_triage_engine "同源归并案卷 · 过熔断与 AI 分诊"
            s8_rules_triage_engine -> s8_human_approval_gate "生成待批治理建议单 (低风险按规直派)"
            s8_eventlog_case_ledger -> s8_system_admin_governor "展示案卷总账与 /why 全链因果溯源"
            s8_system_admin_governor -> s8_human_approval_gate "系统管理员批准 / 驳回 (记 actorId)"
            s8_human_approval_gate -> s8_controlled_actuators "原子抢占派单：入队列 / 唤醒会话 / 切路由"
            s8_controlled_actuators -> s8_receipt_settlement "完工回执自动核销案卷并归档文献馆"
            s8_receipt_settlement -> s8_system_admin_governor "查看处理结果复盘 · 优化下一版规则"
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