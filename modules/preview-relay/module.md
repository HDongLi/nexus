# 模块：服务端预览中继（`modules/preview-relay`）

| 项 | 内容 |
|---|---|
| 负责 | 按工程托管服务端开发预览实例生命周期、回环端口池与进程树监管、以及 `/preview/{slug}/*` 同源 HTTP/SSE/WebSocket 安全反向代理 |
| 规格 | [`docs/spec/preview-relay.md`](../../docs/spec/preview-relay.md)（`PR-01`–`PR-20`） |
| 设计 | [`docs/changes/2026-12-07-dev-workbench/design-d2-preview-relay.md`](../../docs/changes/2026-12-07-dev-workbench/design-d2-preview-relay.md) |
| 建立日期 | 2026-12-07 |

## 公开出口（仅 `index.ts`）

- `createPreviewRelayModule(deps)` → `{ bindings, service, httpProxy, wsUpgradeHandler }`
- `previewRelayContract`（7 条 `user` 级 OpenAPI 路由，`cookieSession`）
- `previewInstances`（Drizzle 表定义，外键指向 `projects(id) ON DELETE CASCADE`）
- `previewRelayErrorCodes`、`previewRelayErrorMessages`
- 事件名与严格载荷校验：`INSTANCE_STARTING`、`INSTANCE_STARTED`、`INSTANCE_STOPPED`、`INSTANCE_FAILED`、`parseEventPayload`
- 工具与可替换件：`createPortPool`、`probeLoopbackPort`、`readPreviewDeclaration`、`validatePreviewDeclaration`、`buildPreviewEnv`、`redactLogText`、`parsePreviewProxyTarget`、`stripSessionCookie`、`rewriteSetCookieHeader`、`rewriteLocationHeader`、`DEFAULT_TUNING`、`FAKE_PREVIEW_APP_SCRIPT`

## 数据表与迁移

- 单表 `preview_instances`（迁移 `apps/api/drizzle/0029_preview_relay.sql`）：
  - 主键 `project_id` 外键 `REFERENCES projects(id) ON DELETE CASCADE`，绝不阻塞工程删除
  - 部分唯一索引 `preview_instances_port_unique`（`WHERE port IS NOT NULL`）做回环端口唯一锁；`port` 永不进入 API 响应与事件载荷
  - 复合索引 `preview_instances_status_active_idx(status, last_active_at)` 服务空闲清扫

## 事件（`source: "preview-relay"`）

| 事件名 | 事务边界 |
|---|---|
| `preview-relay.instance.starting` | 与写 `status='starting'` 同事务 |
| `preview-relay.instance.started` | 与写 `status='running'` 同事务 |
| `preview-relay.instance.stopped` | 与写 `status='stopped'` 同事务（或删工程清理后记录） |
| `preview-relay.instance.failed` | 与写 `status='failed'` 同事务 |

## 环境变量配置

- `PREVIEW_ROOT`（默认 `<DATA_DIR>/previews`）
- `PREVIEW_PORT_MIN`（默认 `19100`）、`PREVIEW_PORT_MAX`（默认 `19299`，须 `>= PREVIEW_PORT_MIN + 15`）
- `PREVIEW_MAX_INSTANCES`（默认 `8`）
- `PREVIEW_IDLE_TIMEOUT_MINUTES`（默认 `30`）
- `PREVIEW_BUILD_TIMEOUT_SECONDS`（默认 `300`）
- `PREVIEW_READY_TIMEOUT_SECONDS`（默认 `90`）
- `PREVIEW_MAX_BODY_MIB`（默认 `20`）

## 依赖方向与隔离

- 单向依赖 `@nexus/projects`、`@nexus/sessions`（仅出口）、`@nexus/event-log`、`@nexus/timers`、`@nexus/db`、`@nexus/http-kit`、`@nexus/contracts`
- 与 `modules/identity` 及 `apps/api/src/http/origin-guard.ts` 彻底解耦：`sessionCookieName`、`originAllowed`、`publicOrigin`、`authenticateSession` 全部经组合根 `wirePreviewRelay` 显式注入
- 在 `NEXUS_FACE_MODE=prod` 下完全不挂载路由、代理、WS 升级处理器、启动对账与空闲清扫定时器

## 明确不管

- 生产数据同步（`R034` 归定制包）
- 批量启停全部工程预览（`C009`/`C010` 退役）、自动复活轮询或 HTML 横幅注入脚本
- 操作系统/容器级多租户沙箱隔离（另立专题）
