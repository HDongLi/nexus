import { pino, type Logger } from "pino";
import { ensureBackupRoot } from "./backup-module.ts";
import { composeApp } from "./compose.ts";
import { HOLDER_SERVICE, openDatabase } from "./database.ts";
import { checkDeployKey } from "./deploy-key.ts";
import { ensureDataJobsRoot } from "./data-jobs-module.ts";
import { ensureDrStagingRoot } from "./dr-extension-module.ts";
import {
  aiGatewayLimitsOf,
  assistantsSeedProblem,
  backupTuningOf,
  gitLimitsOf,
  loadConfig,
  mcpGatewayConfigOf,
  openhandsConfigOf,
  previewRelayTuningOf,
} from "./config.ts";
import { logSerializers } from "./http/log-serializers.ts";
import { listenWithFallback, type Listening } from "./listen.ts";
import { ensurePreviewRoot } from "./preview-relay-module.ts";
import { ensureProjectDocsRoot } from "./project-docs-root.ts";
import { ensureProjectsRoot } from "./projects-root.ts";
import { shutdownApp } from "./shutdown.ts";
import { VERSION } from "./version.ts";

/**
 * 停止时最多等这么久，超时强制退出，不留僵尸进程（实弹条款 15）。
 * 2026-11-29 第 5 片从 8 秒调到 30 秒（设计 05「编排者裁决」5）：要盖住队列关停等一拍的 10 秒
 * 和会话模块关停自己的封顶 21 秒——原先 8 秒就强退，后两段的封顶在真进程里到不了。
 */
const SHUTDOWN_GRACE_MS = 30_000;

/**
 * 进程的一生：读配置 → 连库并迁移 → 装配模块 → 监听 → 等信号 → 干净地停。
 * 启动阶段的每一步失败都直接退出，并留下原因（证据先行）。
 */
async function main(): Promise<void> {
  const config = loadConfig(process.env);
  // serializers：写库的查询错进日志不带参数（2026-12-03 T-0093 审查 D-04），说明在 log-serializers.ts。
  const log = pino({
    level: config.LOG_LEVEL,
    base: { service: "api", version: VERSION },
    serializers: logSerializers,
  });
  // 启动配置里的助手种子不是 JSON 数组：不挡启动，记一行警告（2026-12-02 T-0067，设计 04b 待裁点 9）。
  const seedProblem = assistantsSeedProblem(process.env.ASSISTANTS);
  if (seedProblem !== undefined) log.warn({ problem: seedProblem }, "ASSISTANTS 不合法，当成空的");

  // 工程仓库的根目录不在就建出来；建不出来就不往下走，原因由下面 main().catch 写到标准错误（规格 P-23）。
  await ensureProjectsRoot(config.PROJECTS_ROOT);
  // 工程文档的总目录同理（规格 PD-06，2026-12-03 T-0091）：建不出来就不往下走。
  // 配成相对路径时它回解析之后的绝对路径（2026-12-03 独立审查 D-06），下面交出去的是它，不是配置里的原样。
  const projectDocsRoot = await ensureProjectDocsRoot(config.PROJECT_DOCS_ROOT);
  // 数据工单的暂存盘同理（设计 09「配置」，2026-12-03 T-0089）：不在就建出来，建不出来就不往下走。
  await ensureDataJobsRoot(config.DATA_JOBS_ROOT);
  // 本机备份快照根目录同理（设计 P3「平台本机快照」，2026-12-06 W2-P3-BE）：建不出来就不往下走。
  await ensureBackupRoot(config.BACKUP_ROOT);
  // 异地容灾暂存目录仅在 DR 已配置启用时建 0700 目录；未启用时绝不建目录（规格 DR-06，2026-12-07 W5-P6-BE）。
  if (config.drExtension.dr !== undefined) {
    await ensureDrStagingRoot(config.drExtension.dr.stagingRoot);
  }
  // 服务端开发预览运行与日志根目录同理（设计 D2，2026-12-07）：建不出来就不往下走。
  const previewRoot = await ensurePreviewRoot(config.PREVIEW_ROOT);

  // 配了部署钥匙才查：文件在、读得到、用真执行器时 PATH 上有 ssh（设计 06a「配置」）。
  // 没配不查：验证连接回 409 servers_unconfigured，平台照常起。排在连库之前，同上面那一步。
  if (config.DEPLOY_KEY_FILE !== undefined) {
    await checkDeployKey({
      keyFile: config.DEPLOY_KEY_FILE,
      dataDir: config.DATA_DIR,
      realExecutor: config.SERVERS_EXECUTOR === "ssh",
    });
  }

  // 开库前先拿数据目录的占位锁，锁里记着「服务」：被拒的人（多半是建账号脚本）照它知道该停谁（2026-12-03 T-0045）。
  const database = await openDatabase(config, { holder: HOLDER_SERVICE });
  log.info({ database: database.kind }, "数据库就绪");

  // 模块怎么接在一起只有一份，在 compose.ts 里；测试用的也是它。
  // 组合根的启动顺序（设计 04「文件怎么分」）：连库、迁移（openDatabase）都在 compose 之前；
  // 对账、附件清理和定时器在 compose 里面做；然后才是挂路由、听端口。
  const composed = await composeApp({
    db: database.db,
    log,
    version: VERSION,
    runtime: process.version,
    publicOrigin: config.PUBLIC_ORIGIN,
    passwordMinLength: config.PASSWORD_MIN_LENGTH,
    projectsRoot: config.PROJECTS_ROOT,
    projectDocsRoot,
    dataDir: config.DATA_DIR,
    dataJobsRoot: config.DATA_JOBS_ROOT,
    backupRoot: config.BACKUP_ROOT,
    previewRoot,
    ...(config.DATABASE_URL === undefined ? {} : { databaseUrl: config.DATABASE_URL }),
    backup: { tuning: backupTuningOf(config) },
    drExtensionConfig: config.drExtension,
    previewRelay: { tuning: previewRelayTuningOf(config) },
    seedAssistants: config.ASSISTANTS,
    openhands: openhandsConfigOf(config),
    // Git 端点的两个上限（规格 GA-19）：配置项换算成字节和毫秒交给工程模块。
    gitLimits: gitLimitsOf(config),
    // AI 网关四项运行上限（设计 P5，2026-12-06）：配置项显式透传，避免生产进程漏接。
    aiGatewayLimits: aiGatewayLimitsOf(config),
    chatQuota: config.CHAT_QUOTA,
    sandboxQuota: config.SANDBOX_QUOTA,
    // 代理进程交回执要往哪打：优先对外地址；没配就是本机端口（端口有回落时以实际为准的误差可容忍，
    // 回执真正要紧的是凭据那一样——设计 04「配置」）。
    apiBase: config.PUBLIC_ORIGIN ?? `http://127.0.0.1:${String(config.PORT)}`,
    ...(config.DEPLOY_KEY_FILE === undefined ? {} : { deployKeyFile: config.DEPLOY_KEY_FILE }),
    serversExecutor: config.SERVERS_EXECUTOR,
    ...(config.INSPECTION_MODEL_CREDENTIAL === undefined
      ? {}
      : { inspectionModelCredential: config.INSPECTION_MODEL_CREDENTIAL }),
    // 部署面模式与 OIDC 配置显式透传给组合根（规格 PA-10、PA-24，2026-12-06）。
    faceMode: config.NEXUS_FACE_MODE,
    oidcProviderName: config.OIDC_PROVIDER_NAME,
    ...(config.oidc === undefined ? {} : { oidc: config.oidc }),
    faceBridge: config.faceBridge,
    mcpGatewayConfig: mcpGatewayConfigOf(config),
  });
  const { server, port } = await listenWithFallback(
    composed.app,
    config.HOST,
    config.PORT,
    config.PORT_ATTEMPTS,
  );
  // 非 prod 模式下挂载 /preview/{slug}/* WebSocket 升级处理器（PR-14、PR-18，2026-12-07）。
  if (config.NEXUS_FACE_MODE !== "prod") {
    server.on("upgrade", composed.previewRelay.wsUpgradeHandler);
  }
  log.info(
    { host: config.HOST, port, preferredPort: config.PORT, bootId: composed.bootId },
    "listening",
  );

  // 按次序收四个模块、最后关库那一串在 shutdown.ts：集成测试直接调它。
  installShutdown(log, server, () => shutdownApp(composed, database));
}

function installShutdown(
  log: Logger,
  server: Listening["server"],
  close: () => Promise<void>,
): void {
  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info({ signal }, "正在停止");
    const force = setTimeout(() => {
      log.error("停止超时，强制退出");
      process.exit(1);
    }, SHUTDOWN_GRACE_MS);
    force.unref();
    try {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await close();
      log.info("已停止");
      process.exit(0);
    } catch (err) {
      log.error({ err }, "停止时出错");
      process.exit(1);
    }
  };
  process.on("SIGINT", () => stop("SIGINT").catch(() => process.exit(1)));
  process.on("SIGTERM", () => stop("SIGTERM").catch(() => process.exit(1)));
}

main().catch((err: unknown) => {
  console.error("启动失败：", err);
  process.exit(1);
});
