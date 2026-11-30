import { pino, type Logger } from "pino";
import { composeApp } from "./compose.ts";
import { openDatabase } from "./database.ts";
import { checkDeployKey } from "./deploy-key.ts";
import { loadConfig } from "./config.ts";
import { listenWithFallback, type Listening } from "./listen.ts";
import { ensureProjectsRoot } from "./projects-root.ts";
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
  const log = pino({ level: config.LOG_LEVEL, base: { service: "api", version: VERSION } });

  // 工程仓库的根目录不在就建出来；建不出来就不往下走，原因由下面 main().catch 写到标准错误（规格 P-23）。
  await ensureProjectsRoot(config.PROJECTS_ROOT);

  // 配了部署钥匙才查：文件在、读得到、用真执行器时 PATH 上有 ssh（设计 06a「配置」）。
  // 没配不查：验证连接回 409 servers_unconfigured，平台照常起。排在连库之前，同上面那一步。
  if (config.DEPLOY_KEY_FILE !== undefined) {
    await checkDeployKey({
      keyFile: config.DEPLOY_KEY_FILE,
      dataDir: config.DATA_DIR,
      realExecutor: config.SERVERS_EXECUTOR === "ssh",
    });
  }

  const database = await openDatabase(config);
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
    dataDir: config.DATA_DIR,
    assistants: config.ASSISTANTS,
    chatQuota: config.CHAT_QUOTA,
    sandboxQuota: config.SANDBOX_QUOTA,
    // 代理进程交回执要往哪打：优先对外地址；没配就是本机端口（端口有回落时以实际为准的误差可容忍，
    // 回执真正要紧的是凭据那一样——设计 04「配置」）。
    apiBase: config.PUBLIC_ORIGIN ?? `http://127.0.0.1:${String(config.PORT)}`,
    ...(config.DEPLOY_KEY_FILE === undefined ? {} : { deployKeyFile: config.DEPLOY_KEY_FILE }),
    serversExecutor: config.SERVERS_EXECUTOR,
  });
  const { server, port } = await listenWithFallback(
    composed.app,
    config.HOST,
    config.PORT,
    config.PORT_ATTEMPTS,
  );
  log.info(
    { host: config.HOST, port, preferredPort: config.PORT, bootId: composed.bootId },
    "listening",
  );

  installShutdown(log, server, async () => {
    // 发布模块排最前（设计 06b 的平台关停）：先停探测、再停在途的发布（在跑的命令可能正连着服务器），
    // 清定时器、中止命令、至多等 2 秒，不改任何发布记录的状态——线上是哪一版留给启动对账（规格 RL-51）。
    // 服务器模块排下一个（设计 06a 的平台关停）：清验活的定时器、中止在跑的那一轮，至多等 2 秒，不改任何服务器的状态。
    // 队列排在会话模块前（设计 05「派发器」）：在跑的那一拍可能正在调会话模块合入，先等它收手
    // （最多 10 秒，规格 Q-47），再收代理进程（请退、宽限、强杀），最后关库；状态和轨迹在库里，不怕（规格 A-64）。
    await composed.deploy.service.shutdown();
    await composed.servers.service.shutdown();
    await composed.queue.service.shutdown();
    await composed.sessions.service.shutdown();
    await database.close();
  });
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
