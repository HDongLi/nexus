import { describe, expect, it } from "vitest";
import {
  baseUrlOf,
  blankServerForm,
  createBody,
  saveFailureView,
  saveSteps,
  serverFormError,
  serverFormOf,
  settingsBody,
  updateBody,
  type ServerFormState,
} from "./server-form.ts";
import type { Server, ServerSettings } from "./servers.ts";

const stored: Server = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "演示服务器",
  baseUrl: "https://app.example.com",
  avatar: "演",
  note: "演示用",
  reachability: "unknown",
  reachabilityCheckedAt: "",
  lastReachableAt: "",
  createdAt: "2026-11-30T00:00:00.000Z",
  updatedAt: "2026-11-30T00:00:00.000Z",
};

const PROFILE: ServerSettings = {
  connection: { user: "deploy", host: "10.0.0.1", port: 2222 },
  appRoot: "/srv/nexus",
};

const filled = (patch: Partial<ServerFormState> = {}): ServerFormState => ({
  ...blankServerForm(),
  name: "新服务器",
  ...patch,
});

const withProfile = (patch: Partial<ServerFormState> = {}): ServerFormState =>
  filled({ user: "deploy", host: "10.0.0.1", port: "22", ...patch });

describe("登记和编辑的保存分几步（设计 06a「页面」：登记先 POST，填了档案或应用根目录再 PUT 设置）", () => {
  it("登记、什么都没填：只登记这一步，不发设置", () => {
    expect(saveSteps({ mode: "create", state: filled(), createdId: "" })).toEqual(["create"]);
  });

  it("登记、填了连接档案：两步；只填应用根目录也是两步", () => {
    expect(saveSteps({ mode: "create", state: withProfile(), createdId: "" })).toEqual([
      "create",
      "settings",
    ]);
    expect(
      saveSteps({ mode: "create", state: filled({ appRoot: "/srv/app" }), createdId: "" }),
    ).toEqual(["create", "settings"]);
  });

  it("登记成了、设置没存上（对话框没关）：再点保存只重发设置那一步，不重复登记", () => {
    expect(saveSteps({ mode: "create", state: withProfile(), createdId: stored.id })).toEqual([
      "settings",
    ]);
  });

  it("编辑：四样里有变才发 PATCH，设置总是整体替换", () => {
    const unchanged = serverFormOf(stored, PROFILE);
    expect(saveSteps({ mode: "edit", state: unchanged, server: stored })).toEqual(["settings"]);
    expect(
      saveSteps({ mode: "edit", state: { ...unchanged, note: "改了备注" }, server: stored }),
    ).toEqual(["patch", "settings"]);
  });

  it("编辑、四样存上了、设置没存上：和存成的那条比，没有新改动就只剩设置这一步", () => {
    const state = { ...serverFormOf(stored, PROFILE), name: "改名之后" };
    expect(saveSteps({ mode: "edit", state, server: stored })).toEqual(["patch", "settings"]);
    // PATCH 回的那条已经带着新名字：再保存不再发 PATCH。
    const patched = { ...stored, name: "改名之后" };
    expect(saveSteps({ mode: "edit", state, server: patched })).toEqual(["settings"]);
    // 存成之后人又改了名字：那就要再发一次。
    const again = { ...state, name: "再改一次" };
    expect(saveSteps({ mode: "edit", state: again, server: patched })).toEqual([
      "patch",
      "settings",
    ]);
  });
});

describe("请求体", () => {
  it("登记：名字、头像字去掉首尾空白；三样可省的空着就不带这个键", () => {
    const bare = filled({ name: "  新服务器 \n", baseUrl: "  ", avatar: "  ", note: "" });
    expect(createBody(bare)).toEqual({ name: "新服务器" });
    const full = filled({
      baseUrl: " https://App.example.com/ ",
      avatar: " 生 ",
      note: "备注",
    });
    expect(createBody(full)).toEqual({
      name: "新服务器",
      baseUrl: "https://app.example.com",
      avatar: "生",
      note: "备注",
    });
  });

  it("改：只带变了的那几样；入口地址按规范形式比，写法不同、意思是同一个就不算变", () => {
    const same = serverFormOf(stored, PROFILE);
    expect(updateBody(stored, same)).toBeUndefined();
    expect(updateBody(stored, { ...same, baseUrl: "https://APP.example.com/" })).toBeUndefined();
    expect(updateBody(stored, { ...same, avatar: " 演 " })).toBeUndefined();
    const renamed = { ...same, name: " 改名 ", note: "新备注" };
    expect(updateBody(stored, renamed)).toEqual({ name: "改名", note: "新备注" });
    // 清掉入口地址是把键带上、给空串，不是不带这个键（规格 RL-17：没带的键保持原值）。
    expect(updateBody(stored, { ...same, baseUrl: "" })).toEqual({ baseUrl: "" });
  });

  it("设置是整体替换：两个键都必须带；档案三样都填才是有，否则是 null；应用根目录去掉首尾空白", () => {
    const state = withProfile({ port: " 2222 ", appRoot: " /srv/app " });
    expect(settingsBody(state)).toEqual({
      connection: { user: "deploy", host: "10.0.0.1", port: 2222 },
      appRoot: "/srv/app",
    });
    expect(settingsBody(filled())).toEqual({ connection: null, appRoot: "" });
  });

  it("编辑时表单预填的是服务器现在的四样和这台的连接设置", () => {
    expect(serverFormOf(stored, PROFILE)).toEqual({
      name: "演示服务器",
      baseUrl: "https://app.example.com",
      avatar: "演",
      note: "演示用",
      user: "deploy",
      host: "10.0.0.1",
      port: "2222",
      appRoot: "/srv/nexus",
    });
    // 没配档案：三个框都空着（不是 0、不是 null）。
    expect(serverFormOf(stored, { connection: null, appRoot: "" })).toMatchObject({
      user: "",
      host: "",
      port: "",
      appRoot: "",
    });
  });
});

describe("入口地址的规范形式（同服务器的规则）", () => {
  it("合法的回小写主机、去默认端口、去末尾斜杠；空是没有；不合法回 undefined", () => {
    expect(baseUrlOf("HTTPS://App.Example.com/")).toBe("https://app.example.com");
    expect(baseUrlOf("http://10.0.0.1:80")).toBe("http://10.0.0.1");
    expect(baseUrlOf("http://10.0.0.1:8080")).toBe("http://10.0.0.1:8080");
    expect(baseUrlOf("   ")).toBe("");
    expect(baseUrlOf("app.example.com")).toBeUndefined();
    expect(baseUrlOf("https://app.example.com/x")).toBeUndefined();
  });
});

describe("发出去之前先挡一遍（规格 RL-11 到 RL-13 的规则，同服务器的把关）", () => {
  it("名字必填、最多 64 个字（四字节字符按一个算）", () => {
    expect(serverFormError(filled({ name: "  " }))?.field).toBe("name");
    expect(serverFormError(filled({ name: "🛰".repeat(64) }))).toBeNull();
    expect(serverFormError(filled({ name: "🛰".repeat(65) }))?.field).toBe("name");
  });

  it("入口地址：要是以 http 或 https 开头的地址，不带路径、查询串、账号", () => {
    const bad = [
      "example.com",
      "ftp://a.example.com",
      "https://a.example.com/x",
      "https://a.example.com?x=1",
      "https://u:p@a.example.com",
    ];
    for (const baseUrl of bad)
      expect(serverFormError(filled({ baseUrl }))?.field, baseUrl).toBe("baseUrl");
    expect(serverFormError(filled({ baseUrl: "http://10.0.0.1:8080" }))).toBeNull();
  });

  it("头像字最多 2 个字、中间不能有空白；备注最多 2000 个字", () => {
    expect(serverFormError(filled({ avatar: "生产机" }))?.field).toBe("avatar");
    expect(serverFormError(filled({ avatar: "a b" }))?.field).toBe("avatar");
    expect(serverFormError(filled({ avatar: " 演 " }))).toBeNull();
    expect(serverFormError(filled({ note: "备".repeat(2000) }))).toBeNull();
    expect(serverFormError(filled({ note: "备".repeat(2001) }))?.field).toBe("note");
  });

  it("连接档案要么都留空，要么填全：填了一半，缺的那个框下面说话", () => {
    expect(serverFormError(filled())).toBeNull();
    expect(serverFormError(withProfile())).toBeNull();
    expect(serverFormError(filled({ user: "deploy" }))?.field).toBe("host");
    expect(serverFormError(filled({ host: "10.0.0.1", port: "22" }))?.field).toBe("user");
    expect(serverFormError(withProfile({ port: "" }))?.field).toBe("port");
    expect(serverFormError(filled({ user: "deploy" }))?.message).toContain("填全");
  });

  it("填全了的连接档案各自要合规：登录名、主机、端口", () => {
    for (const user of ["1deploy", "dep loy", "a@b", "-deploy", "x".repeat(65)])
      expect(serverFormError(withProfile({ user }))?.field, user).toBe("user");
    for (const host of ["host/a", "a@b", "-bad", "bad host", "a..b"])
      expect(serverFormError(withProfile({ host }))?.field, host).toBe("host");
    for (const port of ["0", "70000", "22.5", "abc", "-1"])
      expect(serverFormError(withProfile({ port }))?.field, port).toBe("port");
    // IPv4 和带方括号的 IPv6 都收（规格 RL-13 的两例）。
    expect(serverFormError(withProfile())).toBeNull();
    expect(serverFormError(withProfile({ host: "[fe80::1]", port: "2222" }))).toBeNull();
  });

  it("应用根目录是服务器上的绝对路径：以 / 开头，不含 ..；空着是不设", () => {
    expect(serverFormError(filled({ appRoot: "srv/app" }))?.field).toBe("appRoot");
    expect(serverFormError(filled({ appRoot: "/a/../b" }))?.field).toBe("appRoot");
    expect(serverFormError(filled({ appRoot: "/a b" }))?.field).toBe("appRoot");
    expect(serverFormError(filled({ appRoot: "" }))).toBeNull();
    expect(serverFormError(filled({ appRoot: "/srv/nexus/" }))).toBeNull();
  });

  it("登录名放开点号（规格 RL-13 勘误，审查 D-03）：svc.deploy、a.b_c-1 收；点号或短横打头、带 @、带空白、65 个字符还是不收", () => {
    expect(serverFormError(withProfile({ user: "svc.deploy" }))).toBeNull();
    expect(serverFormError(withProfile({ user: "a.b_c-1" }))).toBeNull();
    for (const user of [".deploy", "-deploy", "deploy@prod", "deploy prod", "x".repeat(65)])
      expect(serverFormError(withProfile({ user }))?.field, user).toBe("user");
    // 拒绝时那句提示和服务器规则是同一句话。
    expect(serverFormError(withProfile({ user: ".deploy" }))?.message).toBe(
      "登录名是 1 到 64 个字符，只许字母、数字、下划线、点、连字符，首字符是字母或下划线。",
    );
  });
});

describe("保存失败之后显示什么、留哪些按钮（设计 06a「页面」的两步保存；审查 D-09）", () => {
  const notFound = { title: "找不到", detail: "这条内容可能已经被删掉了。" };
  const network = { title: "连不上服务器", detail: "检查网络，稍后重试。" };
  const deleted = {
    title: "这台服务器已经被删掉了",
    detail: "连接设置没有存。",
    canSave: false,
  };

  it("登记模式、设置那一步回 not_found（服务器在对话框背后被删掉了）：说「已经被删掉了」「连接设置没有存」，不能再保存", () => {
    expect(
      saveFailureView({
        mode: "create",
        steps: ["create", "settings"],
        step: "settings",
        code: "not_found",
        text: notFound,
      }),
    ).toEqual(deleted);
  });

  it("编辑模式、设置那一步回 not_found：这一次发没发改四样那一步都一样，只留取消", () => {
    for (const steps of [["settings"], ["patch", "settings"]] as const)
      expect(
        saveFailureView({
          mode: "edit",
          steps,
          step: "settings",
          code: "not_found",
          text: notFound,
        }),
        steps.join(","),
      ).toEqual(deleted);
  });

  it("编辑模式、改四样那一步就回 not_found：服务器已经不在，填的都没有存，不能再保存", () => {
    expect(
      saveFailureView({
        mode: "edit",
        steps: ["patch", "settings"],
        step: "patch",
        code: "not_found",
        text: notFound,
      }),
    ).toEqual({ title: "这台服务器已经被删掉了", detail: "填的内容都没有存。", canSave: false });
  });

  it("网络失败那条保持原样：登记成了、设置没存上——说清什么存上了、再点会发什么，还能再点保存", () => {
    expect(
      saveFailureView({
        mode: "create",
        steps: ["create", "settings"],
        step: "settings",
        code: "network_error",
        text: network,
      }),
    ).toEqual({
      title: "服务器已登记，连接设置没存上",
      detail: "连不上服务器：检查网络，稍后重试。 再点「保存」只会重发连接设置，不会重复登记。",
      canSave: true,
    });
    // 编辑模式：带不带「改动已保存」看这一次有没有发改四样那一步。
    const unpatched = saveFailureView({
      mode: "edit",
      steps: ["settings"],
      step: "settings",
      code: "network_error",
      text: network,
    });
    expect(unpatched.title).toBe("连接设置没存上");
    expect(unpatched.canSave).toBe(true);
    expect(
      saveFailureView({
        mode: "edit",
        steps: ["patch", "settings"],
        step: "settings",
        code: "network_error",
        text: network,
      }).title,
    ).toBe("改动已保存，连接设置没存上");
  });

  it("登记、改四样那一步的别的失败：原样显示（带请求号），还能再点保存；登记那一步不会是「服务器被删掉了」", () => {
    const broken = {
      title: "服务器出了问题",
      detail: "带上下面的请求号找管理员。",
      requestId: "r-1",
    };
    expect(
      saveFailureView({
        mode: "create",
        steps: ["create"],
        step: "create",
        code: "internal_error",
        text: broken,
      }),
    ).toEqual({ ...broken, canSave: true });
    expect(
      saveFailureView({
        mode: "create",
        steps: ["create"],
        step: "create",
        code: "not_found",
        text: notFound,
      }),
    ).toEqual({ ...notFound, canSave: true });
  });
});
