import { createHash } from "node:crypto";
import type { Declaration } from "./declaration.ts";
import { dataRootOf, projectDirOf } from "./remote.ts";

/**
 * 服务单元全文的生成（设计 06b「七步」里「服务单元长什么样」，2026-11-30）。纯函数，单元测试钉住全文。
 *
 * 用户级、零提权（裁决第 2 题）：连接档案里的用户就是服务的主人，单元和工作目录都归它；
 * 那个账号要有常驻会话（linger），记在 README。WorkingDirectory 指的是 `current` 这个链接，不是某一个发布目录：
 * 服务启动那一刻解析到哪个目录，跑的就是哪个目录；之后链接改指（回退）只要重启，不用重写单元。
 * 平台不注入应用自己的配置和秘密（规格「明确不做的」：应用的配置平台不碰）。
 * 2026-12-04（T-0097，设计 13 裁决 1）多一行 `Environment=NEXUS_DATA_ROOT`：值是平台自己的数据根目录
 * （发布目录之外、发布换了它不换），应用从这里找自己数据的落点。它不是应用的配置——是平台的目录，
 * 规格数据地图 DM-14 和设计 06b「不注入环境变量」那一句的括注 2026-12-03 已对过线。不另起 `Environment=` 段：
 * systemd 的多行 Environment 各自独立，写成一行只放这一个变量。
 * 单元全文变了散列就变，每条绑定下一次发布会重写一次单元——「声明变了就重写」是现成的逻辑，无害。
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
    `Environment=NEXUS_DATA_ROOT=${dataRootOf(input.appRoot, projectId)}`,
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
