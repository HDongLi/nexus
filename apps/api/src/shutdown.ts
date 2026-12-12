import type { DatabaseHandle } from "@nexus/db";
import type { Composed } from "./compose.ts";

/**
 * 平台关停：按次序收 Git 端点和四个模块，最后关库。进程收到信号时 main.ts 调它（信号处理、强退的宽限留在那边）。
 * 2026-11-30 T-0055 审查 D-08 第 1 件从 main.ts 的信号处理里挪出来：留在那里只有真进程收到信号才走得到，
 * 删掉哪一步都没有用例会红；成了函数，集成测试直接调（shutdown.integration.test.ts）。
 * 放成自由函数、不挂成 Composed 上的方法：Composed 手里只有连接（Db），没有能关的库句柄（DatabaseHandle），
 * 挂方法就得给组合根的形状加字段；compose.ts 也已经贴着 400 行的上限。
 *
 * 次序有讲究，别调：
 * - Git 端点排最先（设计 07 的平台关停，2026-12-02）：收在途的子进程（都是本机的 `git http-backend`），至多等 2 秒。
 *   main.ts 的 `server.closeAllConnections()` 本来也会让在途的请求走「客户端断开」那一路，这一步是兜底。
 * - 发布模块排下一个（设计 06b 的平台关停）：先停探测、再停在途的发布（在跑的命令可能正连着服务器），
 *   清定时器、中止命令、至多等 2 秒，不改任何发布记录的状态——线上是哪一版留给启动对账（规格 RL-51）。
 * - 数据地图排在发布之后（设计 13 的平台关停，2026-12-04 T-0097）：它的在跑的轮和发成即量也正连着服务器，
 *   清两个定时器、中止在跑的命令、至多等 2 秒，不改任何落点的状态（规格 DM-31：关停后定时器队列是空的）。
 * - 安检模块排下一个（设计 12 的平台关停，2026-12-03 T-0095）：它在途的调用是出站的 HTTP，和发布正在连服务器是同一类；
 *   排着的问一次丢掉、在途的中止、探活的定时器清掉，至多等 2 秒，什么都不记。它可能正要写会话模块的轨迹，所以排在会话模块之前。
 * - 数据工单模块排在发布模块之后（设计 09 的平台关停，2026-12-03 T-0089）：清派工器和清扫的定时器、
 *   中止在途的调用、至多等 2 秒，不改任何工单的状态——在途那条停在排队或在跑，留给启动对账（规格 DJ-55）。
 * - 服务器模块排下一个（设计 06a 的平台关停）：清验活的定时器、中止在跑的那一轮，至多等 2 秒，不改任何服务器的状态。
 * - 队列排在会话模块前（设计 05「派发器」）：在跑的那一拍可能正在调会话模块合入，先等它收手
 *   （最多 10 秒，规格 Q-47），再收代理进程（请退、宽限、强杀），最后关库；状态和轨迹在库里，不怕（规格 A-64）。
 */
export async function shutdownApp(
  composed: Composed,
  /** 只用到关：真进程给 openDatabase 的句柄，测试可以给记数的。 */
  database: Pick<DatabaseHandle, "close">,
): Promise<void> {
  // prod 模式下开发面模块未启动后台循环，各句柄的 shutdown() 均为幂等空操作，按原次序统一安全收尾（设计 P1）。
  await composed.projects?.git.shutdown();
  // 服务端开发预览中继紧随 Git 端点关停（PR-16、设计 D2，2026-12-07）：清清扫定时器、断 WS、整树收预览子进程。
  await composed.previewRelay?.service.shutdown();
  await composed.deploy?.service.shutdown();
  // 备份编排排在发布之后、数据地图之前（设计 P3，2026-12-06 W2-P3-BE）：清每日定时器、中止在跑远端命令至多 2 秒。
  await composed.backup?.service.shutdown();
  // 异地容灾与存活监控定制扩展紧随备份关停（设计 P6，2026-12-07 W5-P6-BE）：中止在途下载/上传/监控请求至多 2 秒。
  await composed.drExtension?.service.shutdown();
  // 数据地图排在发布之后（设计 13 的平台关停，2026-12-04 T-0097）：在跑的测量、审计、发成即量可能正连着服务器。
  await composed.dataMap?.service.shutdown();
  await composed.inspection?.service.shutdown();
  // AI 网关紧接安检关停（设计 P5，2026-12-06）：在途工作同为出站 HTTP 与定时任务，在 sessions 与 database.close() 之前收完。
  await composed.aiGateway?.service.shutdown();
  // 跨面协同桥紧接 AI 网关关停（2026-12-10 T-0117）：清发件箱与票据清扫定时器、等待在途出站投递收尾。
  await composed.faceBridge?.service.shutdown();
  // 工程文档排在发布之后（设计 10 的平台关停，2026-12-03 T-0091）：清清扫的定时器、等在跑的那一轮至多 2 秒，不改任何记录。
  await composed.projectDocs?.service.shutdown();
  await composed.dataJobs?.service.shutdown();
  await composed.servers?.service.shutdown();
  await composed.queue?.service.shutdown();
  await composed.sessions?.service.shutdown();
  // 控制芯核、在途任务球权计分牌与文献馆排在队列和会话收完之后、关库之前关停（2026-12-10 T-0120 / T-0121）：解除 EventLog 订阅、清轮询与死线定时器、等在途批次落定。
  await composed.cybernetics?.service.shutdown();
  await composed.stalker?.service.shutdown();
  await composed.literature?.service.shutdown();
  await composed.ontology?.service.shutdown();
  await database.close();
}
