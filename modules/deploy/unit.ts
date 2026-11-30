import { createHash } from "node:crypto";
import type { Declaration } from "./declaration.ts";
import { projectDirOf } from "./remote.ts";

/**
 * 服务单元全文的生成（设计 06b「七步」里「服务单元长什么样」，2026-11-30）。纯函数，单元测试钉住全文。
 *
 * 用户级、零提权（裁决第 2 题）：连接档案里的用户就是服务的主人，单元和工作目录都归它；
 * 那个账号要有常驻会话（linger），记在 README。WorkingDirectory 指的是 `current` 这个链接，不是某一个发布目录：
 * 服务启动那一刻解析到哪个目录，跑的就是哪个目录；之后链接改指（回退）只要重启，不用重写单元。
 * 平台不注入任何环境变量（规格「明确不做的」：应用的配置平台不碰）。
 */

export interface UnitInput {
  appRoot: string;
  projectId: string;
  declaration: Declaration;
}

/** systemd 单元文件里 % 是说明符的前缀（%h、%n 之类）：命令里的 % 写成 %% 才是字面的百分号。 */
const escapeUnit = (text: string): string => text.replaceAll("%", "%%");

/** 单元全文，不带末尾的换行（UNIT_SCRIPT 拿 $(cat …) 比对，它去掉末尾的换行）。 */
export function renderUnit(input: UnitInput): string {
  const { projectId, declaration } = input;
  return [
    "[Unit]",
    `Description=nexus app ${projectId}`,
    "After=network.target",
    "",
    "[Service]",
    `WorkingDirectory=${projectDirOf(input.appRoot, projectId)}/current`,
    `ExecStart=${escapeUnit(declaration.start)}`,
    "Restart=on-failure",
    "",
    "[Install]",
    "WantedBy=default.target",
  ].join("\n");
}

/** 一段文本的 sha256（十六进制）：绑定上记的 unit_digest 就是它，一样就不重写单元（规格 RL-44）。 */
export function digestOf(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
