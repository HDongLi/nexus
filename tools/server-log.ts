// 服务器形态的两个脚本怎么落日志（T-0070，2026-12-02）：自己说的话一行一条、带时间；按大小轮转。
// 后端和 ssh 的输出不走这里：它们的文件描述符直接指向日志文件（serve.ts、tunnel.ts 里接），原样追加、不经手。
// 为什么不经手：守护进程自己要是倒了，后端还在往同一个文件里写，一个字节都不丢。
import { createWriteStream } from "node:fs";
import { rename, stat, unlink } from "node:fs/promises";

/** api.log 超过这个大小就轮转。 */
export const LOG_MAX_BYTES = 50 * 1024 * 1024;
/** 轮转后最多留到 .3。 */
export const LOG_KEEP = 3;

export interface LineLog {
  /** 写一行，前面带上时间。 */
  write(line: string): void;
  /** 把缓冲写完。 */
  close(): Promise<void>;
}

export function timestamp(): string {
  return new Date().toISOString();
}

/** 打开一个追加写的日志。写不进去（盘满、目录被删）只在标准错误说一声，不让守护进程因此倒掉。 */
export function openLineLog(file: string): LineLog {
  const stream = createWriteStream(file, { flags: "a" });
  stream.on("error", (err: Error) => {
    console.error(`${timestamp()} 日志 ${file} 写不进去：${err.message}`);
  });
  return {
    write: (line) => {
      stream.write(`${timestamp()} ${line}\n`);
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        stream.end((err: Error | null | undefined) => (err ? reject(err) : resolve()));
      }),
  };
}

/**
 * 超过上限就轮转：api.log → api.log.1，原来的 .1 → .2、.2 → .3，.3 丢掉。没超就不动，回 false。
 * 在后端刚退出、下一次起之前调（serve.ts）：那时没有进程开着这个文件，改名不会撞上占用。
 * catch 只为了吞「那一档本来就不在」；别的原因（目录没了、被占用）照常抛出去，让调用方看见。
 */
export async function rotateLog(
  file: string,
  maxBytes: number = LOG_MAX_BYTES,
  keep: number = LOG_KEEP,
): Promise<boolean> {
  const size = await stat(file).then(
    (info) => info.size,
    () => 0,
  );
  if (size <= maxBytes) return false;
  await unlink(`${file}.${String(keep)}`).catch(() => undefined);
  for (let i = keep - 1; i >= 1; i--) {
    await rename(`${file}.${String(i)}`, `${file}.${String(i + 1)}`).catch(() => undefined);
  }
  await rename(file, `${file}.1`);
  return true;
}
