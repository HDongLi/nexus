// 试用启动器给第一个管理员生成口令（T-0057，2026-11-30）。
// 口令随机生成、只在启动窗口里显示一次：所以它不进命令行参数（会留在 shell 历史里）、不进日志、不写任何文件。
// 只用 ASCII 的字母和数字，去掉容易看错的 0、O、1、l、I——窗口里读一遍就要手敲进登录框，看错一位等于没给。
import { randomInt } from "node:crypto";

/** 字母表：24 个大写、25 个小写、8 个数字，共 57 个字符。没有 0、O、1、l、I。 */
export const PASSWORD_ALPHABET =
  "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789" as const;

/** 缺省长度 12（任务卡 T-0057 定的数）。57 的 12 次方约 2.2e21，够。 */
export const PASSWORD_LENGTH = 12;

/**
 * 口令的字母和数字各至少一个的检查只给测试用；生成不保证这一点，随机就好。
 * 一个字符一个字符地取：randomInt 对任意上界都无偏，不用取模。
 */
export function randomPassword(length = PASSWORD_LENGTH): string {
  let text = "";
  for (let i = 0; i < length; i++) {
    text += PASSWORD_ALPHABET[randomInt(PASSWORD_ALPHABET.length)] ?? "";
  }
  return text;
}
