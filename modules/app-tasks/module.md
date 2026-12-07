# 模块卡：托管应用任务投递入口（app-tasks）

| 项 | 内容 |
|---|---|
| 名字 | `@nexus/app-tasks` |
| 一句话 | 按工程签发的应用投递令牌、先验 Bearer 与限体守卫、两级窗口限频与直通任务队列入队入口 |
| 2026-12-07 | 随生产面 P4（W3-P4-BE）建模块并填实：6 条路由（5 管理 + 1 投递）、单表 `app_task_tokens`、5 类 `EventLog` 事件、`appTasksSubmitGuard`（先验 Bearer 401 零读体 + `hono/body-limit` 413）、`FOR UPDATE` 原子分钟/日两级限频与判重/拦截退还日计数。以[规格](../../docs/spec/app-tasks.md) `AT-01`–`AT-18` 与[设计 P4](../../docs/changes/2026-12-06-prod-face/design-p4-app-tasks.md) 为准 |

## 职责

彻底退役旧版生产机 `.jsonl` 信箱、懒生成 `.token` 文件与每 5 分钟 SSH 拉取转单循环（`R211`），全线取消回环免鉴权（`B-013`）：

1. **按工程签发的应用投递令牌（管理面 5 条 `admin` 路由）**：管理员按工程签发、查看、编辑限频、轮换与吊销 `nx_task_`（256 位随机熵）Bearer 令牌；库内仅存 64 位小写 SHA-256 散列与 14 位展示前缀，一次性明文 `secret` 仅在签发 201 与轮换 200 返回一次。
2. **托管应用任务投递入口（数据面 1 条 `public` 路由）**：`appTasksSubmitGuard` 夹在 `accessGuard` 与 `jsonBodyGuard` 之间，先验 Bearer 令牌（纯可见 ASCII 预检 + 恒时比对，失败 401 零正文读取），再经 `hono/body-limit` 无损限体（缺省 256 KiB，超限 413）。
3. **原子两级限频与直通队列**：单行 `SELECT ... FOR UPDATE` 原子核验并预占 UTC 分钟/日计数（超限 429 带 `Retry-After`）；随后在事务外直调 `@nexus/queue` 出口 `enqueueInternal`（`priority ?? "low"`、`source: "app-tasks-<tokenId>"`、共用 `traceId`），判重命中（200）或安检拦截（422）退还当日计数并保留分钟计数；仅返回最小 6 键 `AppTaskReceipt` 防止碰撞泄密。
4. **部署面权限隔离（`NEXUS_FACE_MODE`）**：`all`/`dev` 模式完整挂载；纯生产隔离模式 `prod` 下完全不挂载，所有 `/api/v1/app-tasks*` 请求回 404。

## 公开接口

- `createAppTasksModule(deps)` → `{ bindings, submitGuard, service }`。`deps`：`db`、`eventLog`、`projectExists`、`queue { enqueueInternal }`；可选 `repo`、`log`、`now`、`tuning`。
- 路由（声明在 `routes.ts` 与 `routes-submit.ts`）：

  | 方法与路径 | operationId | 访问级别 | 作用 |
  |---|---|---|---|
  | `GET /api/v1/app-tasks/tokens` | `listAppTaskTokens` | `admin` | 按可选 `projectId` 列出令牌元数据（含实时 `usedToday`） |
  | `POST /api/v1/app-tasks/tokens` | `createAppTaskToken` | `admin` | 为工程签发令牌并返回一次性 `secret` |
  | `PATCH /api/v1/app-tasks/tokens/{tokenId}` | `updateAppTaskToken` | `admin` | 局部更新名称或分钟/日限频（原值重发不写库不发事件） |
  | `POST /api/v1/app-tasks/tokens/{tokenId}/rotate` | `rotateAppTaskToken` | `admin` | 轮换密文（旧密文立死、限频计数连续） |
  | `DELETE /api/v1/app-tasks/tokens/{tokenId}` | `revokeAppTaskToken` | `admin` | 吊销令牌（历史入队任务不受影响） |
  | `POST /api/v1/app-tasks` | `submitAppTask` | `public`（Bearer 守卫） | 托管应用投递任务入队并返回最小 6 键回执 |

- 专属错误码（`codes.ts`）：`app_tasks_token_invalid`（401）、`app_tasks_token_name_taken`（409）、`app_tasks_payload_too_large`（413）、`app_tasks_text_blocked`（422）、`app_tasks_rate_limited`（429）。

## 文件

| 文件 | 放什么 |
|---|---|
| `index.ts` | 唯一出口：装配、6 条路由绑定、`appTasksSubmitGuard`、错误码翻译与公开导出 |
| `routes.ts`、`routes-submit.ts` | 管理面 5 条与投递面 1 条纯数据路由声明 |
| `schemas.ts`、`codes.ts` | 严格 Zod 形状（复用队列 `enqueueTaskRequest` / `enqueueInspectionSchema`）与 5 个专属错误码 |
| `tokens.ts`、`limits.ts` | `nx_task_` 256 位随机令牌、恒时比对与来源记法；UTC 分钟/日窗口、`Retry-After` 与 diff 纯函数 |
| `events.ts` | 5 类事件名常量与严格 payload 校验 |
| `schema.ts`、`repo.ts` | `app_task_tokens` 表定义（零内部 import）；全部 SQL |
| `shared.ts`、`service.ts`、`submit.ts` | 依赖/默认调参/上下文；令牌生命周期与用例门面（`service.ts` ≤ 300 行）；投递限频与队列入队用例 |
| `*.test.ts` | 纯函数、令牌、窗口、事件与契约形状单元测试 |

## 拥有的表与事件

- **表 `app_task_tokens`**（迁移 `apps/api/drizzle/0027_app_tasks.sql`）：`project_id` 对 `projects.id` 建 `ON DELETE CASCADE` 外键（删工程自动级联清理、不阻删工程）；`(project_id, lower(name))` 唯一索引；`token_hash` 唯一约束；4 条限频与计数非负检查约束；`created_by_id` 不建外键。
- **事件（`source = "app-tasks"`）**：`app-tasks.token.created`、`app-tasks.token.updated`、`app-tasks.token.rotated`、`app-tasks.token.revoked`（4 类与写库同事务）、`app-tasks.task.submitted`（201 新建后发出，与 `queue.task.enqueued` 共享 `traceId`）。

## 不做什么

- 不保留旧路径 `POST /api/ai/{name}/message`、`.jsonl` 信箱文件、懒生成 `.token` 或 SSH 轮询拉取。
- 不向应用令牌开放查询任务正文、取消/置顶/重试任务或跨工程投递权限。
- 不在 `modules/app-tasks` 中复写任务入队 SQL、安检规则或派发逻辑，不与 `modules/queue` 共享事务。
