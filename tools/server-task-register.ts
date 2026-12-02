// 注册一条任务计划怎么登记（T-0070，2026-12-02；存口令的方式按编排者当天的真机结论定）。
// 纯函数，单元测试在 server-tasks.test.ts。口令纪律：口令只从 <home>\secrets\<账号>.password 读第一行，
// 和任务 XML 一起经子进程的标准输入送进去；不进命令行参数（会留在进程列表和终端历史里）、不进日志、不进输出。
// 存口令的任务怎么登记——编排者 2026-12-02 真机实测（临时普通账户），三条里只有第三条通：
//   1. schtasks /Create /XML：口令只从键盘读，管道喂、文件重定向喂都是「用户名或密码不正确」。不用。
//   2. Register-ScheduledTask -Xml -User -Password：口令完全正确也报「用户名或密码不正确」。不用。
//   3. 任务计划的 COM 接口（Schedule.Service → RegisterTaskDefinition，最后一个参数 1 = Password 登录类型）：
//      登记成功、实际运行。读标准输入的那段脚本是固定文字、不含任何秘密；口令和任务 XML 走标准输入。
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { RunPlan } from "./server-procs.ts";

/** 账号本身：`WIN\acct`、`acct@corp.example`、`acct` 都取 `acct`。口令文件按它起名。 */
export function bareAccount(user: string): string {
  return user.split("\\").pop()?.split("@")[0] ?? user;
}

/** 口令文件：<home>\secrets\<账号>.password。 */
export function passwordFile(home: string, user: string): string {
  return join(home, "secrets", `${bareAccount(user)}.password`);
}

export type PasswordResult = { ok: true; password: string } | { ok: false; reason: string };

/** UTF-8 的 BOM。记事本存的文件开头常带着它；文本里带着它，两边都认不出。写成码点，不在源码里放看不见的字符。 */
const BOM = String.fromCharCode(0xfeff);

/** 读口令文件的第一行，去掉首尾空白。文件不在、是空的、存成了 UTF-16，各说一句。报错里不带文件的内容。 */
export async function readPasswordFile(home: string, user: string): Promise<PasswordResult> {
  const file = passwordFile(home, user);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return {
      ok: false,
      reason:
        code === "ENOENT"
          ? `没有口令文件 ${file}：password 方式要把服务账户的口令写在它的第一行（只许服务账户和管理员读，见 README）`
          : `读不了口令文件 ${file}（${code ?? "未知错误"}）`,
    };
  }
  if (text.includes("\0")) {
    return {
      ok: false,
      reason: `口令文件 ${file} 是 UTF-16 编码的：存成 UTF-8 或 ASCII 再试（记事本「另存为」里选）`,
    };
  }
  const first = (text.startsWith(BOM) ? text.slice(1) : text).split(/\r?\n/u, 1)[0]?.trim();
  if (first === undefined || first === "") {
    return { ok: false, reason: `口令文件 ${file} 的第一行是空的：要把服务账户的口令写在第一行` };
  }
  return { ok: true, password: first };
}

/**
 * 经 COM 接口登记时任务 XML 不能带 `<?xml … encoding=…?>` 声明：声明写的 UTF-16 和实际送进去的 UTF-8 对不上，
 * COM 那边报「定义格式错误」（编排者 2026-12-02 真机实测）。模板按 UTF-8 读、去掉声明、去掉首尾空白再送。
 * 开头要是带着 BOM 也一并去掉。
 */
export function stripXmlDeclaration(xml: string): string {
  const body = xml.startsWith(BOM) ? xml.slice(1) : xml;
  return body.replace(/^<\?xml[^>]*\?>/u, "").trim();
}

/** COM 那条路的脚本：固定文字，只有任务名和账户两处随任务变，没有口令。口令和任务 XML 它自己从标准输入读。 */
export function registerScript(name: string, user: string): string {
  const quote = (value: string): string => `'${value.split("'").join("''")}'`;
  return [
    "$ErrorActionPreference = 'Stop'",
    // 让它说出来的话（出错的中文）按 UTF-8 出，这边按 UTF-8 读得回来。
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
    "$ms = New-Object IO.MemoryStream",
    "[Console]::OpenStandardInput().CopyTo($ms)",
    "$all = [Text.Encoding]::UTF8.GetString($ms.ToArray())",
    // 第一行（到第一个换行为止）是口令；之后全是任务 XML。
    "$i = $all.IndexOf([char]10)",
    "if ($i -lt 0) { [Console]::Out.WriteLine('FAILED: no task xml after the password line'); exit 2 }",
    "$p = $all.Substring(0, $i).TrimEnd([char]13)",
    "$xml = $all.Substring($i + 1)",
    "try {",
    "  $svc = New-Object -ComObject Schedule.Service",
    "  $svc.Connect()",
    "  $folder = $svc.GetFolder('\\')",
    "  $td = $svc.NewTask(0)",
    "  $td.XmlText = $xml",
    // 6 = 创建或覆盖（TASK_CREATE_OR_UPDATE）；最后一个参数 1 = Password 登录类型（TASK_LOGON_PASSWORD）。
    `  $null = $folder.RegisterTaskDefinition(${quote(name)}, $td, 6, ${quote(user)}, $p, 1)`,
    `  [Console]::Out.WriteLine('registered ' + ${quote(name)})`,
    "  exit 0",
    "} catch {",
    "  [Console]::Out.WriteLine('FAILED: ' + $_.Exception.Message)",
    "  exit 1",
    "}",
    "",
  ].join("\n");
}

/** 输出里要是混进了口令（按理不会），抹掉再给人看。 */
export function redact(text: string, secret: string | undefined): string {
  return secret === undefined || secret === "" ? text : text.split(secret).join("***");
}

/**
 * 登记一条任务的计划：
 * - S4U（不存口令）：schtasks /Create /XML，文件是系统自己那一种（UTF-16 带声明）。
 * - Password（存口令）：只有 COM 接口这一条路。脚本经 -Command 传（里面没有口令）；标准输入是「口令一行 + 任务 XML」。
 *   两个任务各起一个子进程：哪一个没成一目了然。
 */
export function registerPlans(input: {
  name: string;
  xmlFile: string;
  /** 填好的任务 XML（UTF-8 文本，带着声明也行，这里去掉）。 */
  xmlText: string;
  user: string;
  password: string | undefined;
  schtasks: string;
  powershell: string;
}): RunPlan[] {
  if (input.password === undefined) {
    return [
      {
        label: "schtasks /Create",
        executable: input.schtasks,
        args: ["/Create", "/TN", input.name, "/XML", input.xmlFile, "/F"],
      },
    ];
  }
  return [
    {
      label: "任务计划的 COM 接口（口令和任务 XML 走标准输入）",
      executable: input.powershell,
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        registerScript(input.name, input.user),
      ],
      stdin: `${input.password}\n${stripXmlDeclaration(input.xmlText)}\n`,
    },
  ];
}

/** S4U 注册没成时多说的一句（编排者 2026-12-02 定的话）。工具不去改用户权利，那是管理员的单独步骤。 */
export const S4U_HINT =
  "如果上面说的是「拒绝访问」：服务账户需要『作为批处理作业登录』权利（README 第 6 步）；" +
  "部分 Windows 版本上普通账户不支持免口令方式，可改用 --logon password。";

/** 存口令的方式没成时多说的一句：两个最常见的原因都在 README 第 6 步。 */
export const PASSWORD_HINT =
  "上面说的是「用户名或密码不正确」之类：先看口令文件的第一行是不是服务账户当前的口令，" +
  "再看服务账户有没有『作为批处理作业登录』权利（README 第 6 步，没有它带口令的任务也登不上）。";

/**
 * stop 里「按进程树结束」那一段要管理员：普通账户在本机查不了别的进程的命令行（Get-CimInstance、wmic 一律
 * 「拒绝访问」，编排者 2026-12-02 真机实测），查不到就不该说「都停干净了」。非管理员时明说这一段没做。
 */
export const STOP_NEEDS_ADMIN =
  "不是管理员：普通账户查不了别的进程的命令行，上面只做了「结束任务」，没有核对后端和隧道的进程还在不在。" +
  "要核对、并用进程树结束残留的，请用管理员身份运行这一条。";
