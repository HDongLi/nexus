import type { Db } from "@nexus/db";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ComposeInput } from "../compose.ts";
import { boot, clock, PAGE_ORIGIN, type Clock, type Reply, type TestApp } from "./kit.ts";
import { seedGroup } from "./people.ts";
import { createdId, create as createProjectCall, signIn, type Session } from "./projects.ts";
import { queueTimers, type QueueTimers } from "./queue-stage.ts";

/**
 * 工程文档集成测试的现场（设计 10「验证」，2026-12-03 T-0091）：文档根和仓库根各一个临时目录、由应用的时钟驱动的假定时器、
 * 十八条路由的地址、以某个人的身份发请求的短命令。
 * 直读表、直写盘、写入之后故意抛错的桩在 project-docs-data.ts；十八条路由逐条打的小抄在 project-docs-routes.ts。
 * 甲、乙同组（建工程自动挂组，乙看得见甲的工程）、丙不在组里、管理员 chief 各带登录。只有集成测试会 import 它。
 */

export const docsBase = (projectId: string): string => `/api/v1/projects/${projectId}/docs`;
/** 十八条里不带路径参数的十一条的地址；带 uploadId 的三条用 uploadPath 拼。 */
export interface DocsPaths {
  entries: string;
  tree: string;
  directories: string;
  files: string;
  copy: string;
  move: string;
  download: string;
  content: string;
  search: string;
  location: string;
  uploads: string;
}
export const DOCS = (projectId: string): DocsPaths => {
  const base = docsBase(projectId);
  return {
    entries: `${base}/entries`,
    tree: `${base}/tree`,
    directories: `${base}/directories`,
    files: `${base}/files`,
    copy: `${base}/entries/copy`,
    move: `${base}/entries/move`,
    download: `${base}/download`,
    content: `${base}/content`,
    search: `${base}/search`,
    location: `${base}/location`,
    uploads: `${base}/uploads`,
  };
};
/** 一条上传自己的地址：后面接 /chunks、/finish、/fail。 */
export const uploadPath = (projectId: string, uploadId: string): string =>
  `${docsBase(projectId)}/uploads/${uploadId}`;
const encoded = (value: string): string => encodeURIComponent(value);

export const KIB = 1024;
export const MIB = 1024 * KIB;

/** 发一次请求的入参：body 是 JSON，rawBody 是原始字节（追加一片），headers 是另加的头。 */
export interface SendInit {
  method?: string;
  body?: unknown;
  rawBody?: Uint8Array;
  headers?: Record<string, string>;
  requestId?: string;
  origin?: string;
}
export type Send = (path: string, init?: SendInit) => Promise<Reply>;

/**
 * 以某个人的身份（不给 cookie 就是没登录）发请求：直接交给 app.request()，不走 kit 的 call——下载那一条回的不是 JSON，
 * call 会把它当 JSON 解析炸掉。回应的正文是 JSON 就解开，不是就原样留着字符串。
 */
export function sender(app: TestApp["app"], cookie?: string): Send {
  return async (path, init = {}) => {
    const headers: Record<string, string> = {
      host: new URL(PAGE_ORIGIN).host,
      ...init.headers,
    };
    if (cookie !== undefined) headers.cookie = cookie;
    if (init.origin !== undefined) headers.origin = init.origin;
    if (init.requestId !== undefined) headers["x-request-id"] = init.requestId;
    let body: Uint8Array | string | undefined;
    if (init.rawBody !== undefined) body = init.rawBody;
    else if (init.body !== undefined) {
      headers["content-type"] ??= "application/json";
      body = JSON.stringify(init.body);
    }
    const res = await app.request(path, {
      method: init.method ?? "GET",
      headers,
      ...(body === undefined ? {} : { body }),
    });
    return replyOf(res);
  };
}

/** 登好的一个人：编号、cookie，和以这个人的身份打十八条路由的短命令。 */
export interface Person {
  id: string;
  cookie: string;
  /** 别的形状：别的模块的路由、带 Origin 或别的请求头。cookie 自动带上。 */
  request: Send;
  /** 开传。overwrite 缺省不带。 */
  begin(projectId: string, path: string, size: number, overwrite?: boolean): Promise<Reply>;
  /** 探测。 */
  probe(projectId: string, path: string): Promise<Reply>;
  /** 追加一片：请求体是原始字节，Content-Length 缺省照 bytes 给；给了 contentLength（哪怕是 undefined）就以它为准。 */
  chunk(
    projectId: string,
    uploadId: string,
    offset: number,
    bytes: Uint8Array,
    options?: { replace?: boolean; contentLength?: number | undefined },
  ): Promise<Reply>;
  finish(projectId: string, uploadId: string, size?: number): Promise<Reply>;
  fail(projectId: string, uploadId: string, error?: string): Promise<Reply>;
  /** 一口气传完一个文件（一片）：开传、一片、收口；哪一步没成就把那一步的回应交回去。 */
  upload(
    projectId: string,
    path: string,
    bytes: Uint8Array,
    options?: { overwrite?: boolean },
  ): Promise<Reply>;
  /** 新建一个工程（真 git 裸仓），回它的编号。 */
  newProject(slugPrefix: string): Promise<string>;
}

export interface ProjectDocsStageOptions {
  /** 工程文档模块的可替换件（仓储、调参、可见性判定、文件系统那一层）。定时器缺省接到现场的假队列上。 */
  projectDocs?: Omit<NonNullable<ComposeInput["projectDocs"]>, "timers">;
  /** 工程模块的可替换件（数调用的 git 桩）。 */
  projects?: ComposeInput["projects"];
  /** 沿用已有的现场（同一个库、同一批登录、同一个假定时器队列）。 */
  troupe?: ProjectDocsStage;
  /**
   * 文档根自己指定（一个建好了的临时目录）：要把文件系统那一层换成桩的用例得先知道根在哪。不给就新建一个临时目录。
   * 收场时这个目录照样删掉。
   */
  root?: string;
}

export interface ProjectDocsStage {
  app: TestApp;
  db: Db;
  /** 配置项 PROJECT_DOCS_ROOT：一个临时目录。 */
  root: string;
  projectsRoot: string;
  clock: Clock;
  timers: QueueTimers;
  alice: Person;
  bob: Person;
  carol: Person;
  chief: Person;
  person(username: string, isAdmin?: boolean): Promise<Person>;
  /** 工程目录的绝对路径。 */
  dirOf(projectId: string): string;
  /** 拨表并把到点的定时器放掉，等清扫那一轮收场。 */
  advance(ms: number): Promise<void>;
  /** 直接连跑一轮清扫，等它收场。 */
  sweepNow(): Promise<void>;
  /** 只收掉这个应用的工程文档、服务器、队列和会话（定时器），临时目录留着：同一条用例里还要看定时器队列的场合用它，收尾仍要调 close。 */
  stop(): Promise<void>;
  /** 收掉应用并删掉自己建的临时目录（沿用别的现场时只删文档根）。 */
  close(): Promise<void>;
}

/** 每个库一份用户组：甲、乙同组，丙不在任何组里。建工程自动挂组（工程规格），所以乙看得见甲建的工程。 */
const grouped = new WeakSet<Db>();
const GROUP = "docs-team";

export async function stageProjectDocs(
  db: Db,
  options: ProjectDocsStageOptions = {},
): Promise<ProjectDocsStage> {
  const time = options.troupe?.clock ?? clock();
  const timers = options.troupe?.timers ?? queueTimers(time);
  const root = options.root ?? (await mkdtemp(join(tmpdir(), "nexus-docs-root-")));
  const projectsRoot =
    options.troupe?.projectsRoot ?? (await mkdtemp(join(tmpdir(), "nexus-docs-projects-")));
  const app = await boot({
    db,
    clock: time,
    projectsRoot,
    projectDocsRoot: root,
    ...(options.projects === undefined ? {} : { projects: options.projects }),
    projectDocs: { timers, ...options.projectDocs },
  });
  const sessions = {
    alice: await signIn(db, app.app, "alice"),
    bob: await signIn(db, app.app, "bob"),
    carol: await signIn(db, app.app, "carol"),
    chief: await signIn(db, app.app, "chief", true),
  };
  if (!grouped.has(db)) {
    grouped.add(db);
    await seedGroup(db, {
      name: GROUP,
      memberIds: [sessions.alice.user.id, sessions.bob.user.id],
    });
  }
  const stage: ProjectDocsStage = {
    app,
    db,
    root,
    projectsRoot,
    clock: time,
    timers,
    alice: await person(app, sessions.alice),
    bob: await person(app, sessions.bob),
    carol: await person(app, sessions.carol),
    chief: await person(app, sessions.chief),
    person: async (username, isAdmin) => person(app, await signIn(db, app.app, username, isAdmin)),
    dirOf: (projectId) => join(root, projectId),
    async advance(ms) {
      time.tick(ms);
      timers.fire();
      await app.projectDocs.service.sweeper.whenIdle();
    },
    sweepNow: () => app.projectDocs.service.sweeper.sweepNow(),
    async stop() {
      await app.projectDocs.service.shutdown();
      await app.servers.service.shutdown();
      await app.queue.service.shutdown();
      await app.sessions.service.shutdown();
    },
    async close() {
      await stage.stop();
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
      if (options.troupe === undefined)
        await rm(projectsRoot, { recursive: true, force: true }).catch(() => undefined);
    },
  };
  return stage;
}

async function person(app: TestApp, session: Session): Promise<Person> {
  const send = sender(app.app, session.cookie);
  const json = (path: string, method: string, body?: unknown): Promise<Reply> =>
    send(path, { method, ...(body === undefined ? {} : { body }) });
  const chunk = async (
    projectId: string,
    uploadId: string,
    offset: number,
    bytes: Uint8Array,
    more: { replace?: boolean; contentLength?: number | undefined } = {},
  ): Promise<Reply> => {
    const query = `?offset=${String(offset)}${more.replace ? "&replace=1" : ""}`;
    const headers: Record<string, string> = { "content-type": "application/octet-stream" };
    // 缺省照 bytes 的长度给；给了 contentLength（哪怕是 undefined）就以它为准。
    const length = "contentLength" in more ? more.contentLength : bytes.byteLength;
    if (length !== undefined) headers["content-length"] = String(length);
    return send(`${uploadPath(projectId, uploadId)}/chunks${query}`, {
      method: "POST",
      headers,
      rawBody: bytes,
    });
  };
  const me: Person = {
    id: session.user.id,
    cookie: session.cookie,
    request: send,
    begin: (projectId, path, size, overwrite) =>
      json(`${docsBase(projectId)}/uploads`, "POST", {
        path,
        size,
        ...(overwrite === undefined ? {} : { overwrite }),
      }),
    probe: (projectId, path) => send(`${docsBase(projectId)}/uploads?path=${encoded(path)}`),
    chunk,
    finish: (projectId, uploadId, size) =>
      json(`${uploadPath(projectId, uploadId)}/finish`, "POST", size === undefined ? {} : { size }),
    fail: (projectId, uploadId, error) =>
      json(`${uploadPath(projectId, uploadId)}/fail`, "POST", error === undefined ? {} : { error }),
    async upload(projectId, path, bytes, more = {}) {
      const begun = await me.begin(projectId, path, bytes.byteLength, more.overwrite);
      if (begun.status !== 201) return begun;
      const uploadId = (begun.body as { upload: { id: string } }).upload.id;
      const appended = await chunk(
        projectId,
        uploadId,
        0,
        bytes,
        more.overwrite ? { replace: true } : {},
      );
      if (appended.status !== 200) return appended;
      return me.finish(projectId, uploadId);
    },
    newProject: async (slugPrefix) =>
      createdId(await createProjectCall(app.app, session.cookie, { slug: slugPrefix })),
  };
  return me;
}

/** 把 app.request() 的回应读成和 call() 一样的形状：正文是 JSON 就解开，不是（下载的字节流）就留成字符串。 */
async function replyOf(res: Response): Promise<Reply> {
  const text = await res.text();
  let body: unknown = text;
  if (text !== "") {
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      body = text;
    }
  } else body = undefined;
  const error = (body as { error?: Reply["error"] } | undefined)?.error;
  return {
    status: res.status,
    headers: res.headers,
    body,
    error,
    setCookies: res.headers.getSetCookie(),
    requestId: res.headers.get("x-request-id") ?? "",
  };
}
