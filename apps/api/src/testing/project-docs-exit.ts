import { shutdownApp } from "../shutdown.ts";
import { boot, createTestDatabase } from "./kit.ts";

/**
 * 关停之后进程能不能自己退（任务书 §11 条款 15；规格 PD-39 的清扫是本模块唯一常驻的定时器）：project-docs-sweep
 * 把它当子进程起，从「关停返回」量到「进程退出」的毫秒数。真定时器（不换成假的）、真清扫一轮、真关停。
 * 关停返回之后往标准输出写一行记号（唯一的一次输出），然后**不调 process.exit**：事件循环里还剩什么句柄，进程就退不出去——
 * 退出码 0、记号之后 10 秒内退了才算成。脚本本身不是测试文件，没人 import 它。
 */
const database = await createTestDatabase();
const app = await boot({ db: database.db });
// 启动那一轮跑完、下一轮约上了（定时器句柄在模块里），再关停：清的就是它。
if (!app.projectDocs.service.sweeper.state().scheduled) throw new Error("清扫没有约下一轮");
await app.projectDocs.service.sweeper.whenIdle();
await shutdownApp(app, database);
process.stdout.write("shutdown-done\n");
