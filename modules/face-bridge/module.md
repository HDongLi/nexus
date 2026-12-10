# 模块卡：跨面协同桥（face-bridge）

| 项 | 内容 |
|---|---|
| 名字 | `@nexus/face-bridge` |
| 一句话 | `Prod ⇄ Dev` 跨面协同桥：机间 HMAC-SHA256 鉴权防重放、无口令名单异步同步、60 秒一次性单点换票与跨面意见双向流转 |
| 2026-12-10 | 随 Wave 2 Slice 2B（`T-0117`）建立，对齐 [`design-2b-cross-face-bridge.md`](../../docs/changes/2026-12-10-two-tier-admin-bridge/design-2b-cross-face-bridge.md) 与迁移 `0032_cross_face_bridge.sql` |

## 职责

连接独立部署的生产面专机（`NEXUS_FACE_MODE=prod`）与开发中枢专机（`NEXUS_FACE_MODE=dev`），闭合三条跨面链路：

1. **`Prod → Dev` 无口令用户名单异步同步（`L2DT`）**：`Prod` 建号、改名、启停、删号、OIDC 首登建号/并号及启动对账快照经持久化退避发件箱异步推送 `{ username, displayName, status, sourceNode }`（口令散列绝不出本机）；`Dev` 物化无口令行，停用联动同事务吊销 `Dev` 全部会话与 Git PAT，严格保护 `Dev` 本机原生账号（`source_node IS NULL`）与异源账号不被覆盖。
2. **`Prod → Dev` 60 秒一次性单点换票（强防夺权）**：签票强制核验节点一致性并拦截撞上 `Dev` 原生或异源账号的夺权请求（`403 bridge_account_conflict`）；32 字节高熵票据仅以 SHA-256 摘要落库、经 `/bridge/login#ticket=...` 片段跳转、单条 `DELETE ... RETURNING` 消费即焚兑换 `auth_method='bridge'` 会话。
3. **`Prod ⇄ Dev` 跨面意见流转与完结回写（`E1-S5`）**：`Prod` 提意见与追加留言即时落库后经发件箱幂等汇聚至 `Dev`（按 `projectSlug` 映射 `Dev` 工程，未匹配时保底写入 `remoteProjectId` 不丢单）；`Dev` 分拣与队列完结后将公开状态、`mergeCommit` 与公开帖（`answer`/`notice`，严格剥离 `internal` 备注）异步幂等回写源 `Prod`。

本模块仅依赖基础包（`@nexus/contracts`、`@nexus/db`、`@nexus/event-log`、`@nexus/http-kit`、`@nexus/timers`），不直接 import 其他业务模块，由组合根经窄端口装配。

## 公开接口

- `createFaceBridgeModule(deps)` → `{ bindings, m2mGuard, service }`
- 路由（8 条，声明在 `routes.ts`）：
  - `GET /api/v1/bridge/status`（`user`，三面常挂）
  - `POST /api/v1/bridge/sso-tickets`（`user` + `noStore`，`prod`/`all`）
  - `POST /api/v1/bridge/sso-exchange`（`public` + `originGuard` + `noStore`，`dev`/`all`）
  - `GET /api/v1/bridge/synced-users`（`user`，`dev`/`all`）
  - `POST /api/v1/bridge/m2m/roster`（`public` + `faceBridgeM2mGuard`，`dev`/`all`）
  - `POST /api/v1/bridge/m2m/tickets`（`public` + `faceBridgeM2mGuard`，`dev`/`all`）
  - `POST /api/v1/bridge/m2m/feedback`（`public` + `faceBridgeM2mGuard`，`dev`/`all`）
  - `POST /api/v1/bridge/m2m/feedback-updates`（`public` + `faceBridgeM2mGuard`，`prod`/`all`）

## 拥有的表

- `face_bridge_outbox`：退避发件箱（部分唯一索引合并 `pending` 同键最新快照，指数退避 `min(300s, 2s * 2^attempts)`，上限 12 次）。
- `face_bridge_tickets`：一次性单点票据表（仅存 64 位 SHA-256 摘要主键，默认 TTL 60s，在途上限 1000）。
- `face_bridge_nonces`：机间 HMAC 300 秒防重放随机数账本。

## 不做什么

- 数据库零明文共享密钥、零明文单点票据、零跨机口令散列传输。
- 不开放 `Dev → Prod` 反向建号或反向单点登录。
- 不走全局 `fetch`、不跟随任何 `3xx` 重定向、不拼接用户输入 URL。
