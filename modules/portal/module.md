# 模块卡：应用大厅与生产管理台（portal）

| 项 | 内容 |
|---|---|
| 名字 | `@nexus/portal` |
| 一句话 | 应用入口元数据、用户应用大厅只读聚合与生产管理台全量聚合及零组授权告警 |
| 2026-12-06 | 随 Wave 2A-P2（W2-P2-BE）建模块并填实：四条路由、一张表 `portal_app_entries`、一类审计事件 `portal.entry.updated`、子路径保留前缀与并发防撞、公网明文外链拦截、零组授权告警。以[规格](../../docs/spec/apps-portal.md) `AP-01` 至 `AP-10` 与[设计 P2](../../docs/changes/2026-12-06-prod-face/design-p2-apps.md) 为准 |

## 职责

在不修改 `modules/projects` 既有七键 `Project` 契约的前提下，承载面向生产面的应用入口配置与两张只读聚合视图：

1. **应用入口元数据（`portal_app_entries`）**：按工程可选配置入口模式（`subpath` 同源子路径或 `external` 外部链接）、子路径、外部地址、图标（封闭白名单）、一句话简介（≤ 200 码点）、是否在大厅上架（`published`）与排序权重（`-10000..10000`）。未建行工程按默认规则参与聚合，子路径默认推导为 `/<slug>/`。
2. **应用大厅读面（`GET /api/v1/portal/apps`）**：按 `projects.list(caller)`（`G-32` 唯一权限判定）过滤当前用户可见、存在权威生效绑定（`deploy.deployedTargetOf` 非空）且 `published = true` 的工程；按 `sortOrder` 升序、再按 `slug` 升序；纯读库零执行器零 `git`。
3. **生产管理台读面（`GET /api/v1/portal/admin/apps`）**：面向管理员聚合全部工程，附带权威生效绑定快照（服务器名、健康态、运行版本、提交号、发布与探测时刻）、启用绑定数、授权用户组数（来自 `projects.groupCoverageByProject()`）与零组授权告警 `zeroGroupWarning = deployed && groupCount === 0`；已部署在前，同组内按 `sortOrder` 与 `slug` 升序。

## 公开接口

- `createPortalModule(deps)` → `{ bindings, service }`。`deps`：`db`、`eventLog`、`projects { list, slugOf, groupCoverageByProject }`、`deploy { listAllBindings, deployedTargetOf }`、`servers { factsOf }`；可选 `repo`、`now`。
- 路由（声明在 `routes.ts`，标签 `portal`）：

  | 方法与路径 | operationId | 访问级别 | 作用 |
  |---|---|---|---|
  | `GET /api/v1/portal/apps` | `listPortalApps` | `user` | 当前用户可见、已上线且上架的应用大厅清单 |
  | `GET /api/v1/portal/admin/apps` | `listProdAdminApps` | `admin` | 生产管理台全量应用聚合与零组授权告警 |
  | `PUT /api/v1/portal/admin/apps/{projectId}` | `upsertPortalAppEntry` | `admin` | 创建或更新工程入口元数据（409 子路径冲突、400 保留前缀/不安全外链/非法参数） |
  | `DELETE /api/v1/portal/admin/apps/{projectId}` | `resetPortalAppEntry` | `admin` | 删除自定义行恢复默认子路径配置（幂等） |

- 新增错误码（`codes.ts`）：`portal_subpath_taken`（409）、`portal_subpath_reserved`（400）、`portal_insecure_entry_url`（400）。

## 文件

| 文件 | 放什么 |
|---|---|
| `index.ts` | 唯一出口：装配、四条路由绑定、全部公开导出 |
| `routes.ts`、`schemas.ts` | 四条路由纯数据声明；`AppEntryConfig`、`PortalApp`、`AuthoritySnapshot`、`ProdAdminApp` 严格形状 |
| `rules.ts`、`codes.ts` | 纯规则（子路径格式与保留前缀表、公网明文 `http://` 拦截、图标白名单、排序与零组告警）；三个错误码 |
| `events.ts` | `PORTAL_ENTRY_UPDATED`（`portal.entry.updated`）及严格 payload 校验 |
| `schema.ts`、`repo.ts` | `portal_app_entries` 表与部分唯一索引；全部 SQL |
| `shared.ts`、`read.ts`、`service.ts` | 依赖与上下文；两条只读聚合路径；用例门面与写路径（`service.ts` ≤ 300 行） |
| `rules.test.ts`、`service.test.ts` | 纯规则表驱动单测与不碰数据库的用例单测 |

## 拥有的表与事件

- **表 `portal_app_entries`**（迁移 `apps/api/drizzle/*_portal.sql`）：`project_id` 主键引用 `projects.id`（`ON DELETE CASCADE`，删工程自动清理且不阻挡删工程）；`entry_mode` 检查约束（`'subpath'` | `'external'`）；`effective_subpath` 条件唯一索引（`WHERE effective_subpath IS NOT NULL`）兜底并发防撞；`updated_by_id` 不建外键以免阻挡删账号。
- **事件 `portal.entry.updated`**：`source = "portal"`、`subject = projectId`、`payload = { projectId, actorId, entryMode, published, reset }`，与写库同一事务提交；原值重发或重置原本默认的工程不写库、不发事件。

## 不做什么

- 不改 `modules/projects` 既有七键 `Project` 契约，不建第二套可见性/角色表。
- 读接口绝不起子进程、不跑 `git`、不发远端探测，不透出服务器路径、主机连接信息、服务单元名或内部端口。
- 不保留旧路径（`/api/my/apps`、`/api/platform/prod-apps`、`/api/dev-console-base`、`/api/session/echo`）。
