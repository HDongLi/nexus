import { access, chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkDeployKey, sshKnownHostsFile } from "./deploy-key.ts";

/**
 * 配了部署钥匙时的启动检查（设计 06a「配置」与「开发机上没有 ssh」，2026-11-30 T-0049）：
 * 平台不读钥匙的内容，只查文件在、读得到，POSIX 上权限只给运行平台的那一个用户；
 * 用真执行器时还要 PATH 上找得到 ssh、建出 known_hosts 的目录。
 * 这里不装 ssh：PATH 由用例指到一个临时目录。
 */

/** 不是钥匙：真实检查从头到尾不读它，内容是什么都一样。 */
const KEY_MARK = "not-a-key-just-a-marker\n";
const SSH_FILE = process.platform === "win32" ? "ssh.exe" : "ssh";
/** Windows 的 PATH 查找认 PATHEXT：把它限成 .EXE，用例造的空文件才算可执行文件。 */
const IS_WINDOWS = process.platform === "win32";

let dir: string;
let keyFile: string;
let dataDir: string;
let binDir: string;
let savedPath: string | undefined;
let savedPathext: string | undefined;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "nexus-deploy-key-"));
  keyFile = join(dir, "deploy-key");
  dataDir = join(dir, "data");
  binDir = join(dir, "bin");
  await mkdir(dataDir);
  await mkdir(binDir);
  await writeFile(keyFile, KEY_MARK, "utf8");
  // POSIX 上先给成只许自己读写：缺省权限（644）会被检查按「权限太宽」拒掉，而下面几条用例验的又不是这一样
  //（2026-11-30 持续集成 #44 实弹：Windows 不查权限位，所以开发机上是绿的）。专门验权限的那几条自己再 chmod。
  if (!IS_WINDOWS) await chmod(keyFile, 0o600);
  savedPath = process.env.PATH;
  savedPathext = process.env.PATHEXT;
  process.env.PATH = binDir;
  if (IS_WINDOWS) process.env.PATHEXT = ".EXE";
}, 30_000);

afterEach(async () => {
  restore("PATH", savedPath);
  restore("PATHEXT", savedPathext);
  await rm(dir, { recursive: true, force: true });
});

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

/** 往临时目录里放一个叫 ssh 的空文件：检查只做文件系统查找，不运行它。 */
async function pretendSshInstalled(): Promise<void> {
  await writeFile(join(binDir, SSH_FILE), "");
}

const check = (overrides: Partial<Parameters<typeof checkDeployKey>[0]> = {}): Promise<void> =>
  checkDeployKey({ keyFile, dataDir, realExecutor: true, ...overrides });

describe("平台自己的 known_hosts（设计 06a「配置」）", () => {
  it("在数据目录下的 ssh/ 里，数据目录挪了它跟着挪", () => {
    expect(sshKnownHostsFile(".data")).toBe(join(".data", "ssh", "known_hosts"));
    expect(sshKnownHostsFile("/srv/nexus")).toBe(join("/srv/nexus", "ssh", "known_hosts"));
  });
});

describe("钥匙文件在、ssh 找得到", () => {
  it("通过；建出 known_hosts 的目录（文件本身由 ssh 第一次连时写，平台不建）", async () => {
    await pretendSshInstalled();
    await expect(check()).resolves.toBeUndefined();
    await expect(access(join(dataDir, "ssh"))).resolves.toBeUndefined();
    await expect(access(sshKnownHostsFile(dataDir))).rejects.toThrow();
  });

  it("数据目录下已经有 ssh/ 这个目录时不报错", async () => {
    await pretendSshInstalled();
    await mkdir(join(dataDir, "ssh"));
    await expect(check()).resolves.toBeUndefined();
  });
});

describe("配错了就起不来，原因点名是哪一项配置", () => {
  it("钥匙文件不在：拒绝，话里点名 DEPLOY_KEY_FILE；不建 known_hosts 的目录", async () => {
    const missing = join(dir, "no-such-key");
    await expect(check({ keyFile: missing })).rejects.toThrow(/DEPLOY_KEY_FILE/);
    await expect(access(join(dataDir, "ssh"))).rejects.toThrow();
  });

  it("配的是目录不是文件：拒绝", async () => {
    await expect(check({ keyFile: binDir })).rejects.toThrow(/DEPLOY_KEY_FILE/);
  });

  it("PATH 上找不到 ssh：拒绝，话里同时点名 ssh 和 DEPLOY_KEY_FILE；known_hosts 的目录不建", async () => {
    await expect(check()).rejects.toThrow(/DEPLOY_KEY_FILE[\s\S]*ssh/);
    await expect(access(join(dataDir, "ssh"))).rejects.toThrow();
  });

  it("用仓里的假执行器时不要求 ssh，也不建 known_hosts 的目录（它用不着）", async () => {
    await expect(check({ realExecutor: false })).resolves.toBeUndefined();
    await expect(access(join(dataDir, "ssh"))).rejects.toThrow();
  });
});

describe.skipIf(IS_WINDOWS)("POSIX 上钥匙的权限", () => {
  it("只给运行平台的那一个用户：通过", async () => {
    await pretendSshInstalled();
    await chmod(keyFile, 0o600);
    await expect(check()).resolves.toBeUndefined();
  });

  it.each([
    ["同组的人能读", 0o640],
    ["谁都能读", 0o644],
    ["别人能写", 0o620],
  ])("%s：拒绝，话里说清怎么改", async (_label, mode) => {
    await pretendSshInstalled();
    await chmod(keyFile, mode);
    const err = await check().catch((error: unknown) => error);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/DEPLOY_KEY_FILE/);
    expect((err as Error).message).toMatch(/chmod 600/);
  });
});
