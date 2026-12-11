# 模块卡：应用大厅与生产管理台（portal）

| 项 | 内容 |
|---|---|
| 名字 | `@nexus/portal` |
| 一句话 | 应用入口元数据（含企业业务域分组）、用户应用大厅只读聚合与生产管理台两级管理员聚合及零访问覆盖告警 |
| 2026-12-11 | 随 Wave 4（`T-0123`）新增迁移 `0035_portal_app_category.sql`，为 `portal_app_entries` 增加 `category`（禁控制字符、去除首尾空白、`0..32` 码点）：输出契约 `AppEntryConfig` 升为 8 键、`PortalApp` 升为 13 键；`PUT /api/v1/portal/admin/apps/{projectId}` 接受可选 `category?: string`（省略时新建默认空串、更新保留既有行 `category` 且重发严格幂等）。以[规格](../../docs/spec/apps-portal.md)与[设计](../../docs/changes/2026-12-11-user-portal-reset/design.md)为准 |
| 2026-12-10 | 随 Wave 2A（`T-0115`）升级两级管理员分权：三条管理路由访问级别为 `user` + 用例层按系统管理员或工程管理员过滤与 403 拦截，`ProdAdminApp` 扩展 `directUserCount` 与零访问覆盖告警 |
| 2026-12-06 | 随 Wave 2A-P2（W2-P2-BE）建模块并填实：四条路由、一张表 `portal_app_entries`、一类审计事件 `portal.entry.updated`、子路径保留前缀与并发防撞、公网明文外链拦截、零组授权告警。以[规格](../../docs/spec/apps-portal.md) `AP-01` 至 `AP-10` 与[设计 P2](../../docs/changes/2026-12-06-prod-face/design-p2-apps.md) 为准 |

## 职责

在不修改 `modules/projects` 既有七键 `Project` 契约的前提下，承载面向生产面的应用入口配置与两张只读聚合视图：

1. **应用入口元数据（`portal_app_entries`）**：按工程可选配置入口模式（`subpath` 同源子路径或 `external` 外部链接）、子路径、外部地址、图标（封闭白名单）、一句话简介（≤ 200 码点）、企业业务域分组 `category`（禁控制字符、首尾去空白、≤ 32 码点）、是否在大厅上架（`published`）与排序权重（`-10000..10000`）。未建行工程按默认规则参与聚合，子路径默认推导为 `/<slug>/`，业务域分组默认为空串 `""`。
2. **应用大厅读面（`GET /api/v1/portal/apps`）**：按 `projects.list(caller)`（`G-32` 唯一权限判定）过滤当前用户可见、存在权威生效绑定（`deploy.deployedTargetOf` 非空）且 `published = true` 的工程；按 `sortOrder` 升序、再按 `slug` 升序；纯读库零执行器零 `git`。
3. **生产管理台读面（`GET /api/v1/portal/admin/apps`）**：面向系统管理员（全量工程）与工程管理员（所辖工程）聚合应用运行态，附带权威生效绑定快照（服务器名、健康态、运行版本、提交号、发布与探测时刻）、启用绑定数、授权用户组数、直接访问用户数与零访问覆盖告警 `zeroGroupWarning = deployed && groupCount === 0 && directUserCount === 0`；已部署在前，同组内按 `sortOrder` 与 `slug` 升序。

## 公开接口

- `createPortalModule(deps)` → `{ bindings, service }`。`deps`：`db`、`eventLog`、`projects { list, slugOf, groupCoverageByProject, isProjectAdmin, listAdministeredProjectIds, viewerCoverageByProject }`、`deploy { listAllBindings, deployedTargetOf }`、`servers { factsOf }`；可选 `repo`、`now`。
- 路由（声明在 `routes.ts`，标签 `portal`）：

  | 方法与路径 | operationId | 访问级别 | 作用 |
  |---|---|---|---|
  | `GET /api/v1/portal/apps` | `listPortalApps` | `user` | 当前用户可见、已上线且上架的应用大厅清单（`PortalApp` 13 键） |
  | `GET /api/v1/portal/admin/apps` | `listProdAdminApps` | `user`（用例层限两级管理员） | 生产管理台应用聚合与零访问覆盖告警 |
  | `PUT /api/v1/portal/admin/apps/{projectId}` | `upsertPortalAppEntry` | `user`（用例层限两级管理员） | 创建或更新工程入口元数据（`category` 可选向后兼容；409 子路径冲突、400 保留前缀/不安全外链/非法参数） |
  | `DELETE /api/v1/portal/admin/apps/{projectId}` | `resetPortalAppEntry` | `user`（用例层限两级管理员） | 删除自定义行恢复默认子路径与空业务域分组配置（幂等） |

- 新增错误码（`codes.ts`）：`portal_subpath_taken`（409）、`portal_subpath_reserved`（400）、`portal_insecure_entry_url`（400）。

## 文件

| 文件 | 放什么 |
|---|---|
| `index.ts` | 唯一出口：装配、四条路由绑定、全部公开导出 |
| `routes.ts`、`schemas.ts` | 四条路由纯数据声明；`AppEntryConfig`（8 键）、`UpsertAppEntryInput`（7 必填 + 可选 `category`）、`PortalApp`（13 键）、`AuthoritySnapshot`、`ProdAdminApp` 严格形状 |
| `rules.ts`、`codes.ts` | 纯规则（子路径格式与保留前缀表、公网明文 `http://` 拦截、图标白名单、`validateCategory` 业务域分组校验、8 字段比对、排序与零覆盖告警）；三个错误码 |
| `events.ts` | `PORTAL_ENTRY_UPDATED`（`portal.entry.updated`）及严格 5 键 payload 校验 |
| `schema.ts`、`repo.ts` | `portal_app_entries` 表（含 `category`）与部分唯一索引；全部 SQL |
| `shared.ts`、`read.ts`、`service.ts` | 依赖与上下文；两条只读聚合路径；用例门面与向后兼容幂等写路径（`service.ts` ≤ 300 行） |
| `rules.test.ts`、`service.test.ts`、`category.test.ts` | 纯规则表驱动单测、不碰数据库的用例单测、以及业务域分组与省略 `category` 向后兼容幂等真值表单测 |

## 拥有的表与事件

- **表 `portal_app_entries`**（迁移 `0024_portal.sql`、`0035_portal_app_category.sql`）：`project_id` 主键引用 `projects.id`（`ON DELETE CASCADE`，删工程自动清理且不阻挡删工程）；`entry_mode` 检查约束（`'subpath'` | `'external'`）；`effective_subpath` 条件唯一索引（`WHERE effective_subpath IS NOT NULL`）兜底并发防撞；`category text NOT NULL DEFAULT ''` 承载企业业务域分组；`updated_by_id` 不建外键以免阻挡删账号。
- **事件 `portal.entry.updated`**：`source = "portal"`、`subject = projectId`、`payload = { projectId, actorId, entryMode, published, reset }`，与写库同一事务提交；仅修改 `category` 或重置仅自定义了 `category` 的行同样发事件，原值重发或重置原本默认的工程不写库、不发事件。

## 不做什么

- 不改 `modules/projects` 既有七键 `Project` 契约，不建第二套可见性/角色表。
- 读接口绝不起子进程、不跑 `git`、不发远端探测，不透出服务器路径、主机连接信息、服务单元名或内部端口。
- 不保留旧路径（`/api/my/apps`、`/api/platform/prod-apps`、`/api/dev-console-base`、`/api/session/echo`）。
