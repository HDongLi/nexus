import { createFakeFiles, listDir, localOf } from "@nexus/deploy";
import type { DatabaseHandle, Db } from "@nexus/db";
import { readlink, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { APP_ROOT, declaration, type DeployStage, stageDeploy } from "./testing/deploy-stage.ts";
import { bindingIdOf, logRows, releaseIdOf, releaseRow } from "./testing/deploy-tables.ts";
import { capability, fresh, mark, ownHost, realDirs, sawCommand } from "./testing/deploy-flow.ts";
import { createTestDatabase } from "./testing/kit.ts";
import { git } from "./testing/projects.ts";
import { waitFor } from "./testing/servers-stage.ts";

/**
 * 落真目录（规格 RL-40、RL-41、RL-43；设计 06b「执行器往下加的三样」第 3 样）：这台机器有 tar 和 sh、建得了符号链接才跑。
 * 判的是能力，不是平台（设计 06b「端到端」末尾）：Windows 开发机建得了链接但改名盖不住已有的链接，那条跳过；Linux 的持续集成上跑。
 */

let database: DatabaseHandle;
let stage: DeployStage;
const db = (): Db => database.db;

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageDeploy(database.db);
}, 60_000);

afterAll(async () => {
  await stage.close();
  await database.close();
});

describe.skipIf(!realDirs)(
  "真目录（规格 RL-40、RL-41；这台机器有 tar 和 sh、建得了符号链接才跑）",
  () => {
    it("收到的包解开后等于那个提交的内容；构建命令写的文件之后的步骤看得到", async () => {
      const files = createFakeFiles(join(stage.dataDir, "real"));
      const local = await stageDeploy(db(), {
        files,
        dataDir: join(stage.dataDir, "real-app"),
        projectsRoot: stage.projectsRoot,
      });
      try {
        const projectId = await local.alice.newProject(fresh("real-proj"));
        const head = await stage.pushFiles(projectId, {
          "nexus.deploy.json": declaration({ build: "echo built > built.txt" }),
          "README.md": "# v1\n",
        });
        const serverId = await local.chief.server(fresh("real-srv"), {
          connection: ownHost("real"),
        });
        const bindingId = bindingIdOf(await local.chief.bind(projectId, serverId));
        const id = releaseIdOf(await local.alice.release(bindingId));
        await local.settled();
        const row = await releaseRow(db(), id);
        const errors = local.app.log
          .entries()
          .filter((entry) => Number(entry.level) >= 40)
          .map((entry) => JSON.stringify(entry.err));
        expect(
          row?.status,
          `${row?.reason}；${(await logRows(db(), id)).map((line) => line.text).join(" | ")}；${errors.join(" ; ")}`,
        ).toBe("succeeded");
        const dir = localOf(files, `${APP_ROOT}/${projectId}/releases/${id}`);
        // 解开来的等于那个提交里的全部文件（直接问裸仓），加上构建命令写的那一个。
        const committed = (
          await git(
            ["ls-tree", "-r", "--name-only", head],
            join(stage.projectsRoot, `${projectId}.git`),
          )
        )
          .split("\n")
          .map((name) => name.trim())
          .filter((name) => name !== "");
        expect((await listDir(files, `${APP_ROOT}/${projectId}/releases/${id}`)).sort()).toEqual(
          [...committed, "built.txt"].sort(),
        );
        expect(await readFile(join(dir, "README.md"), "utf8")).toBe("# v1\n");
        expect(await readFile(join(dir, "built.txt"), "utf8")).toBe("built\n");
        expect(await readFile(join(dir, "nexus.deploy.json"), "utf8")).toContain("dist/main.js");
      } finally {
        await local.stop();
      }
    }, 60_000);

    it.skipIf(!capability.canReplaceLink)(
      "发两次：第二次发到构建时「当前」指向前一次的完整目录，发完指向第二次；前一次的文件一个字节没变（规格 RL-43；这台机器改名盖不住已有的符号链接就跳过，Windows 开发机是这种）",
      async () => {
        const files = createFakeFiles(join(stage.dataDir, "link"));
        const local = await stageDeploy(db(), {
          files,
          dataDir: join(stage.dataDir, "link-app"),
          projectsRoot: stage.projectsRoot,
        });
        try {
          const projectId = await local.alice.newProject(fresh("link-proj"));
          await stage.pushFiles(projectId, {
            "nexus.deploy.json": declaration({ build: "echo built > built.txt" }),
            "README.md": "# v1\n",
          });
          const serverId = await local.chief.server(fresh("link-srv"), {
            connection: ownHost("link"),
          });
          const bindingId = bindingIdOf(await local.chief.bind(projectId, serverId));
          const first = releaseIdOf(await local.alice.release(bindingId));
          await local.settled();
          const projectDir = `${APP_ROOT}/${projectId}`;
          const firstDir = localOf(files, `${projectDir}/releases/${first}`);
          // Windows 上文件接口回的链接目标是反斜杠，Linux 是原样存的正斜杠：比之前归一。
          const currentTarget = async (): Promise<string> =>
            (await readlink(localOf(files, `${projectDir}/current`))).split("\\").join("/");

          await stage.pushFiles(projectId, { "README.md": "# v2\n" });
          const at = mark(local);
          local.fake.script.push({ step: "step", commandIncludes: "echo built", outcome: "hang" });
          const second = releaseIdOf(await local.alice.release(bindingId));
          await waitFor("第二次的构建那一条命令", () => sawCommand(local, "echo built", at));
          // 第二次发到构建时：「当前」还是指向前一次那个完整的目录。
          expect(await currentTarget()).toBe(`releases/${first}`);
          local.fake.script.pop();
          local.fake.releaseHanging();
          await local.settled();
          expect(await currentTarget()).toBe(`releases/${second}`);
          expect(await readFile(join(firstDir, "README.md"), "utf8")).toBe("# v1\n");
          expect(await readFile(join(firstDir, "built.txt"), "utf8")).toBe("built\n");
          // 碰「当前」的只有最后那一次改名：临时链接不见了。
          expect((await readdir(localOf(files, projectDir))).sort()).toEqual([
            "current",
            "releases",
          ]);
        } finally {
          await local.stop();
        }
      },
      60_000,
    );
  },
);
