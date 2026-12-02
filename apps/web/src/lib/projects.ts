import type { paths } from "@nexus/api-client";

type ListOk = NonNullable<
  paths["/api/v1/projects"]["get"]["responses"][200]
>["content"]["application/json"];
type DetailOk = NonNullable<
  paths["/api/v1/projects/{projectId}"]["get"]["responses"][200]
>["content"]["application/json"];

/** 一条工程记录。形状来自生成的契约，与清单、新建、改回的是同一个。 */
export type Project = NonNullable<ListOk>["projects"][number];

/** 工程详情：记录加最新一次提交。 */
export type ProjectDetail = NonNullable<DetailOk>["project"];

/** 清单接口的成功回体。 */
export type ProjectList = NonNullable<ListOk>;

/** 显示名空着就回落成短名（规格 P-30）。 */
export function displayNameOf(project: Pick<Project, "slug" | "displayName">): string {
  return project.displayName === "" ? project.slug : project.displayName;
}

/**
 * 头像字空着就回落成显示内容的首个字符（规格 P-30、P-37）：先看头像字，再看显示名，
 * 显示名也空才轮到短名。这里只能给一个字符，什么都不剩时给问号。
 */
export function avatarOf(project: Pick<Project, "slug" | "displayName" | "avatar">): string {
  if (project.avatar !== "") return project.avatar;
  const first = Array.from(displayNameOf(project))[0];
  return first ?? "?";
}

/** 提交编号给人看的前八位；悬停时能看到全的，由调用方拿原值去设 title。 */
export function shortCommit(commitId: string): string {
  return commitId.slice(0, 8);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 地址里的工程编号是不是编号的形状。不是的（手滑、别人发来的半截地址）直接当不存在处理，
 * 不必去问接口要一个「请求不合法」：那是给程序调用者的话，不是给顺着链接来的人的。
 */
export function isProjectId(value: string): boolean {
  return UUID.test(value);
}

/**
 * 删除对话框里输入的短名和这个工程的短名是不是逐字相等（规格 P-48）：相等「删除」才点得动。
 * 两边都不修剪、不分大小写地放宽——这一道是让人亲手把名字敲对，不是在猜他想敲什么。
 */
export function slugConfirmed(slug: string, typed: string): boolean {
  return typed !== "" && typed === slug;
}

/** 清单页地址栏里的 search：删成了从详情页带过来一个短名。 */
export interface ProjectsSearch {
  /** 刚删掉的工程的短名；清单上据此说一句「已删除 <短名>」。不带就不说。 */
  deleted?: string;
}

/** 清单上那句「已删除 <短名>」。 */
export interface DeletedNotice {
  slug: string;
  text: string;
}

/**
 * 从地址栏的 search 里读那句「已删除」（规格 P-48）。
 * 它只跟着那一次跳转走：刷新、点侧栏回清单都不带，所以刷新后不残留；不是字符串的（手敲的地址）当没说。
 */
export function deletedNoticeOf(search: Record<string, unknown>): DeletedNotice | null {
  const slug = search.deleted;
  if (typeof slug !== "string" || slug === "") return null;
  return { slug, text: `已删除 ${slug}` };
}

/**
 * 按编号给工程起名，给发布历史这类「历史比工程活得久」的地方用（设计 08「页面」连带一处，2026-12-02 T-0079）。
 * 清单取到了而编号不在里面：工程删了（规格 P-46：删掉了对任何人都不再存在），说「已删除」；
 * 从前这里说「取不到」，话不对——取到了，只是它已经没了。清单还没到才真叫取不到，不下结论。
 * 发布历史只有管理员看得到已删工程的行（规格 RL-59 勘误），管理员看得见全部工程，清单里没有就是没了。
 */
export function knownProjectName(
  projectId: string,
  projects: readonly Project[] | undefined,
): string {
  if (projects === undefined) return "（工程名取不到）";
  const project = projects.find((item) => item.id === projectId);
  return project === undefined ? "（工程已删除）" : displayNameOf(project);
}
