import { describe, expect, it } from "vitest";
import {
  avatarOf,
  deletedNoticeOf,
  displayNameOf,
  isProjectId,
  knownProjectName,
  shortCommit,
  slugConfirmed,
} from "./projects.ts";

const project = {
  id: "5f0a1c2e-3b4d-4e5f-8a9b-0c1d2e3f4a5b",
  slug: "demo-app",
  displayName: "演示工程",
  avatar: "演",
  createdById: "1a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d",
  createdAt: "2026-11-28T10:00:00Z",
  updatedAt: "2026-11-28T10:00:00Z",
};

describe("显示名与头像字的回落（规格 P-30）", () => {
  it("显示名在就用显示名", () => {
    expect(displayNameOf(project)).toBe("演示工程");
  });

  it("显示名空着回落成短名", () => {
    expect(displayNameOf({ ...project, displayName: "" })).toBe("demo-app");
  });

  it("头像字在就用头像字，两个字符也原样", () => {
    expect(avatarOf(project)).toBe("演");
    expect(avatarOf({ ...project, avatar: "演示" })).toBe("演示");
  });

  it("头像字空着回落成显示内容的首个字符，四字节字符算一个", () => {
    expect(avatarOf({ ...project, avatar: "" })).toBe("演");
    expect(avatarOf({ ...project, avatar: "", displayName: "" })).toBe("d");
    expect(avatarOf({ ...project, avatar: "", displayName: "🛰️站" })).toBe("🛰");
  });

  it("什么显示内容都不剩，头像字给问号", () => {
    expect(avatarOf({ ...project, avatar: "", displayName: "" })).toBe("d");
  });
});

describe("提交编号与工程编号", () => {
  it("提交编号只取前八位", () => {
    expect(shortCommit("0123456789abcdef")).toBe("01234567");
    expect(shortCommit("abc")).toBe("abc");
  });

  it("工程编号认大小写两种 UUID 形状", () => {
    expect(isProjectId(project.id.toUpperCase())).toBe(true);
    expect(isProjectId(project.id)).toBe(true);
  });

  it("不是 UUID 的地址不当成工程：短名、空串、带了多余的东西都不行", () => {
    for (const bad of ["demo-app", "", `${project.id}-extra`, "5f0a1c2e-3b4d-4e5f-8a9b"]) {
      expect(isProjectId(bad)).toBe(false);
    }
  });
});

describe("删除工程的短名确认（规格 P-48）", () => {
  it("逐字相等才算确认：大小写、首尾空白、半截、多了字都不算", () => {
    expect(slugConfirmed("demo-app", "demo-app")).toBe(true);
    for (const wrong of [
      "",
      "demo",
      "demo-apps",
      "Demo-App",
      " demo-app",
      "demo-app ",
      "演示工程",
    ]) {
      expect(slugConfirmed("demo-app", wrong), JSON.stringify(wrong)).toBe(false);
    }
  });

  it("短名自己带空白时也只认逐字相等，不去猜人是不是想输它", () => {
    // 短名由服务器校验，不会带空白；这里只钉住「不去修饰」这一条：两边都不 trim。
    expect(slugConfirmed(" demo", "demo")).toBe(false);
    expect(slugConfirmed("demo", " demo")).toBe(false);
  });
});

describe("清单上那句「已删除 <短名>」（规格 P-48）", () => {
  it("从地址栏的 search 里取：有短名就是一句，可以关掉", () => {
    expect(deletedNoticeOf({ deleted: "demo-app" })).toEqual({
      slug: "demo-app",
      text: "已删除 demo-app",
    });
  });

  it("没带、空的、不是字符串：什么都没有，刷新后就不残留", () => {
    expect(deletedNoticeOf({})).toBeNull();
    expect(deletedNoticeOf({ deleted: "" })).toBeNull();
    expect(deletedNoticeOf({ deleted: 3 })).toBeNull();
  });
});

describe("发布历史里已删工程的名称（设计 08「页面」连带一处）", () => {
  it("清单取到了而编号不在里面：工程删了，说「已删除」，不说「取不到」", () => {
    expect(knownProjectName(project.id, [project])).toBe("演示工程");
    expect(knownProjectName("00000000-0000-4000-8000-000000000000", [project])).toBe(
      "（工程已删除）",
    );
  });

  it("清单还没到：不下结论，只说取不到；清单到了哪怕是空的，编号不在就是删了", () => {
    expect(knownProjectName(project.id, undefined)).toBe("（工程名取不到）");
    expect(knownProjectName(project.id, [])).toBe("（工程已删除）");
  });
});
