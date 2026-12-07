import type { ApiFailure } from "@nexus/api-client";
import {
  blockLines,
  deleteBlockedDetail,
  deleteForbiddenDetail,
  type DeleteBlocker,
  type DeleteBlockLine,
  orderBlockers,
} from "./delete-blocked.ts";
import { type FailureDetails } from "./failure-details.ts";
import { aiGatewayFailure } from "./ai-gateway.ts";
import { dataJobsFailure } from "./data-jobs-failure.ts";
import { oidcFailure } from "./oidc.ts";
import { projectDocsFailure } from "./project-docs-failure.ts";

// 响应里 details 的认形状在 failure-details.ts（2026-12-02 T-0069 拆出去，为了这个文件不超 400 行，同 delete-blocked.ts 的做法）。
// 工程文档的七句在 project-docs-failure.ts（2026-12-03 T-0092，同一个理由）；数据工单的六句在 data-jobs-failure.ts（2026-12-04 T-0090）：
// explainFailure 开头先问它们。这里原样再交出去：页面、api.ts 和测试都只认 failure.ts 这一个出口，import 不用改。
export {
  detailsOf,
  type FailureDetails,
  type FailureIssue,
  type InspectionHit,
} from "./failure-details.ts";

/** 还要等多久，给人看的写法：不满一分钟说秒，满了说分钟（向上取整，别说早了）。 */
export function waitingTime(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 1) return "稍后";
  if (seconds < 60) return `${Math.ceil(seconds)} 秒后`;
  return `${Math.ceil(seconds / 60)} 分钟后`;
}

/** 锁定的那句话。「稍后」是词，前面不空格；数字前面空一格。 */
function lockoutDetail(seconds: number | undefined): string {
  const wait = waitingTime(seconds);
  return `请${wait === "稍后" ? "" : " "}${wait}再试。`;
}

/**
 * 废弃被强制闸拦下的那句话（A-58）：说清拦下的是什么——提交、改动、还是两者都有。
 * 服务器没给出数的时候不编数字，只说有没收尾的活。
 */
function unmergedDetail(details: FailureDetails): string {
  const reasons: string[] = [];
  if (details.commits !== undefined && details.commits > 0)
    reasons.push(`还有 ${details.commits} 个没进默认分支的提交`);
  if (details.dirty === true) reasons.push("工作树里还有没提交的改动");
  const cause = reasons.length > 0 ? reasons.join("，") : "里面可能有没收尾的活";
  return `${cause}。确认不要了，就点「强制废弃」再确认一次。`;
}

/** 一句标题、一句现在能怎么办；要找管理员的失败再带一个请求号。 */
export interface Explanation {
  title: string;
  detail: string;
  /** 只有服务器出了问题、或者不认识的失败才带：找管理员时对得上日志。口令不对这类预期的失败不带，带了只是噪音。 */
  requestId?: string;
  /**
   * 逐条列出来的那几行（删除工程被挡时用，规格 P-41）：每条说什么被挡了、去哪儿处理。
   * 页面逐行常显，不把它们揉进 detail 那一句话里。
   */
  lines?: DeleteBlockLine[];
}

/** 一行的形状在 delete-blocked.ts；这里再交出去一次，页面只认 failure.ts 这一个出口。 */
export type { DeleteBlockLine };

/**
 * 服务器给了话就用它那句，没给（空的、全是空白）才用页面自己的。
 * 2026-11-30（T-0043，审查 D-08）：队列里状态对不上的四个码用它——服务器看得到这条任务此刻的状态，说得出是哪一种；
 * 页面的固定文案有时正好说反（重试撞上判重键时那句「只有失败或已取消的任务能重试」，对一条已取消的任务说，
 * 人会以为页面坏了）。
 */
function saidByServer(failure: ApiFailure, own: string): string {
  const said = failure.message.trim();
  return said === "" ? own : said;
}

/** 删除被挡的整段说明：标题一句、逐条的几行、合起来的一句版。reasons 要已经排好序。 */
function deleteBlocked(reasons: readonly DeleteBlocker[]): Explanation {
  return {
    title: "这个工程现在删不了",
    detail: deleteBlockedDetail(reasons),
    lines: blockLines(reasons),
  };
}

/**
 * 删除工程时被拒的 403：删除的对话框里照服务器的话说「删除」（explainFailure 里同一个码说的是「改」，
 * 改显示名的对话框照旧用它）。正文和它的来历在 delete-blocked.ts。
 */
export function explainProjectDeleteForbidden(failure: ApiFailure): Explanation {
  return { title: "权限不够", detail: deleteForbiddenDetail(failure.message) };
}

/**
 * 把一次失败翻成给人看的一句话，必要时带上「现在能怎么办」。
 * 认识的码照规格的错误码表来说（docs/spec/identity.md）；不认识的，5xx 说成服务器的问题，
 * 其余原样转述服务器的话。
 */
export function explainFailure(failure: ApiFailure, details: FailureDetails = {}): Explanation {
  // 工程文档的码先问它那一张表（设计 10「失败翻译」）：认得就是它说的；不认得（含上传队列内部处理的两个 409）接着往下翻。
  const docs = projectDocsFailure(failure);
  if (docs !== undefined) return docs;
  // 数据工单的六句同上（设计 09「失败翻译」，2026-12-04 T-0090）：其中 data_job_in_flight 是发布模块预检的码，两句并存——
  // 确认卡里逐条显示的那句在 lib/deploy.ts 的 REASON_SENTENCES，这里是发起那一下被拒（409）时接住的那一句。
  const dataJobs = dataJobsFailure(failure);
  if (dataJobs !== undefined) return dataJobs;
  // 生产面 OIDC 与安全并号的新增码在 lib/oidc.ts（规格 PA-12、PA-21，2026-12-07 W2-P1-FE）。
  const oidc = oidcFailure(failure);
  if (oidc !== undefined) return oidc;
  // AI 网关的 14 个错误码在 lib/ai-gateway.ts（规格错误码表，2026-12-07 W2-P5-FE）。
  const aiGateway = aiGatewayFailure(failure);
  if (aiGateway !== undefined) return aiGateway;
  switch (failure.code) {
    case "auth_invalid_credentials":
      return { title: "用户名或口令不对", detail: "检查一下再试。" };
    case "auth_locked_out":
      return { title: "试错次数太多", detail: lockoutDetail(details.retryAfterSeconds) };
    case "auth_account_disabled":
      return { title: "账号已停用", detail: "找管理员重新启用。" };
    case "auth_required":
      return { title: "需要登录", detail: "登录已失效，请重新登录。" };
    case "auth_forbidden":
      return { title: "权限不够", detail: "这个账号做不了这件事，找管理员。" };
    case "csrf_origin_mismatch":
      return { title: "页面地址对不上", detail: "用管理员给的地址重新打开，再试一次。" };
    case "auth_current_password_wrong":
      return { title: "旧口令不对", detail: "重新输入现在的口令。" };
    case "auth_password_too_weak":
      // 最短长度是服务器的配置，页面不知道，照服务器说的转述。
      return { title: failure.message, detail: "换一个更长的。" };
    case "auth_password_reused":
      return { title: "新口令和旧口令一样", detail: "换一个没用过的口令。" };
    case "invalid_request":
      return { title: "提交的内容不合法", detail: failure.message };
    case "projects_slug_taken":
      return { title: "短名已被占用", detail: "换一个短名再试。" };
    case "projects_forbidden":
      return { title: "权限不够", detail: "只有创建者和管理员能改这个工程。" };
    case "projects_creation_failed":
      return {
        title: "工程没有建成",
        detail: "仓库没有建起来，什么都没有留下。稍后再试；还不行带请求号找管理员。",
        requestId: failure.requestId,
      };
    case "projects_delete_blocked":
      // 规格 P-40、P-41（2026-12-02 T-0079）：照 details.reasons 逐条说，不靠拆服务器那句 message。
      // 预期内的失败：说清楚怎么办就好，不带请求号。lines 给页面逐行常显；detail 是同一段话的一句版。
      // 这里的 reasons 也过一遍次序：detailsOf 排过，直接调 explainFailure 传 details 的调用方没排。
      return deleteBlocked(orderBlockers(details.reasons));
    case "not_found":
      return { title: "找不到", detail: "这条内容可能已经被删掉了。" };
    case "identity_username_taken":
      // 规格 G-41：护栏的几种 409 要让人看得懂是哪一种。用户名撞了是字段的事，
      // 对话框会把它挪到用户名那一栏挨着说；这里的标题就是那一栏的话。
      return { title: "用户名已被占用", detail: "换一个用户名再试。" };
    case "identity_group_name_taken":
      return { title: "组名已被占用", detail: "换一个组名再试。组名不分大小写。" };
    case "identity_last_admin":
      return {
        title: "这是最后一个管理员",
        detail: "系统至少要留一个启用的管理员。先建一个或启用另一个管理员，再来改这一个。",
      };
    case "identity_self_change":
      return {
        title: "不能对自己做这个",
        detail:
          "停用、删除、降级和重置口令都不能落在自己头上。要改自己的口令，用账号菜单里的「修改口令」。",
      };
    case "identity_user_has_projects":
      return {
        title: "建过工程的账号只能停用",
        detail: "这个账号创建过工程，删掉会让这些工程没有创建者。要收走权限就停用它。",
      };
    // 会话域的码（docs/spec/ai-sessions.md 错误码表，第 4 片接进来）。
    case "sessions_name_taken":
      return { title: "名字已被占用", detail: "换一个名字再试。" };
    case "sessions_quota_exceeded":
      return {
        title: "配额用完了",
        detail: "在跑的聊天位或在役的沙盒到了上限。先停掉一个，再来建新的。",
      };
    case "sessions_assistant_unavailable":
      return {
        title: "助手现在不可用",
        detail: "配置里的助手没有就绪。稍后再试，还不行找管理员检查助手的配置。",
      };
    case "sessions_sandbox_busy":
      return { title: "沙盒正忙", detail: "它的助手还在处理一轮。等这一轮结束再合入。" };
    case "sessions_sandbox_nothing_to_merge":
      return {
        title: "没有可合入的提交",
        detail: "这个沙盒的分支上没有默认分支缺少的提交（或者已经合入、废弃了）。",
      };
    case "sessions_sandbox_closed":
      return { title: "沙盒已收场", detail: "它已经合入或废弃，不能再启动它的会话。" };
    case "sessions_sandbox_conflict":
      return {
        title: "合入撞上冲突",
        detail: "默认分支没有动。平台已给沙盒的会话派了解冲突的指令，等它处理完再合入一次。",
      };
    case "sessions_sandbox_unmerged":
      return {
        title: "沙盒里还有没收尾的活",
        detail: unmergedDetail(details),
      };
    case "sessions_message_blocked":
      return {
        title: "发送被拦下了",
        detail: "内容里有像凭据的东西。检查后再发；这条消息没有留下任何记录。",
      };
    case "sessions_attachment_too_large":
      return { title: "附件太大", detail: "图片最大 10 MB，其他文件最大 20 MB。" };
    case "sessions_start_failed":
      return {
        title: "会话没能启动",
        detail: "稍后再试；还不行带下面的请求号找管理员。",
        requestId: failure.requestId,
      };
    case "sessions_merge_failed":
      return {
        title: "合入没有完成",
        detail: "默认分支没有动，什么都没变。稍后再试；还不行带下面的请求号找管理员。",
        requestId: failure.requestId,
      };
    // 助手管理的两个码（设计 04b「错误码」，2026-12-02 T-0069）。都是预期内的 409：说清楚怎么办就好，不带请求号。
    case "sessions_assistant_taken":
      return { title: "编号已被占用", detail: "换一个编号再试。" };
    case "sessions_assistant_in_use":
      // 移除被挡：去哪儿处理（会话页收起），以及「对话记录都还在」——不说明的话，人会以为删助手连带删了记录。
      return {
        title: "还有会话在用这个助手",
        detail: "先在会话页把用它的会话收起，再来移除。移除不影响已有的对话记录。",
      };
    // 队列域的六个码（docs/spec/queue.md 错误码表，第 5 片接进来，2026-11-29）。都是预期内的失败：
    // 说清楚怎么办就好，不带请求号。状态对不上的四个多半是别人（或派发器）刚改了这条任务——
    // 紧跟着的一次重取会把页面带到现状，所以固定文案里都说「刷新后再看」（重试那一码说的是谁能重试）。
    // 2026-11-30（T-0043，审查 D-08）：状态对不上的这四个码，服务器给了 message 就照它那句（saidByServer）；
    // 被拦下、沙盒没了这两个码「怎么办」的话在页面这边，不转述服务器的。
    case "queue_text_blocked":
      return {
        title: "任务说明被拦下了",
        detail: "内容里有像凭据的东西，这段说明没有入队，哪里都没有留下。检查后再试。",
      };
    case "queue_task_closed":
      return {
        title: "任务已经收场",
        detail: saidByServer(
          failure,
          "它已经完成、失败或被取消，不能再这样操作。刷新后就是最新的状态。",
        ),
      };
    case "queue_not_queued":
      return {
        title: "任务不在排队中",
        detail: saidByServer(failure, "只有排队中的任务能置顶。它可能已经开始跑了，刷新后再看。"),
      };
    case "queue_not_waiting":
      return {
        title: "任务不在等人",
        detail: saidByServer(failure, "只有等人的任务能继续。它可能已经回到在跑，刷新后再看。"),
      };
    case "queue_not_retryable":
      return {
        title: "这个任务不能重试",
        detail: saidByServer(failure, "只有失败或已取消的任务能重试。"),
      };
    case "queue_sandbox_gone":
      return {
        title: "沙盒已经被废弃",
        detail: "它的沙盒没有了，继续不了。先取消这个任务，再点「重试」换一个新沙盒来做。",
      };
    // 服务器域的三个码（docs/spec/release.md 错误码表，第 6 片第一波接进来，2026-11-30）。都是预期内的 409：
    // 说清楚怎么办就好，不带请求号。
    case "servers_name_taken":
      // 规格 RL-11：名字不分大小写全平台唯一。对话框把这句挪到名字那一栏挨着说（同建号的做法），这里的标题就是那一栏的话。
      return { title: "服务器名字已被占用", detail: "换一个名字再试。名字不分大小写。" };
    case "servers_has_bindings":
      // 规格 RL-19：这台上还有工程绑着就不许删。原因是库的引用约束拒绝的，系统只把它翻成这个码。
      return {
        title: "这台服务器上还有工程绑着",
        detail: "先把绑在这台上的工程移走，再来移除服务器。",
      };
    case "servers_unconfigured":
      // 规格 RL-14、RL-20：两样原因服务器分不出是哪一样（它只知道「用不了」），两样都说到。
      return {
        title: "还不能验证连接",
        detail:
          "平台没有配置部署钥匙，或者这台服务器没有填连接档案。没填的话点「编辑」填上；部署钥匙是平台所在机器的配置项，要找装平台的人。",
      };
    // 发布域的五个码（docs/spec/release.md 错误码表，第 6 片第二波接进来，2026-11-30）。四个 409、一个 422，都是预期内的失败：
    // 说清楚怎么办就好，不带请求号。点发布之前确认卡里已经把预检的原因逐条显示过，这里是「第二下还是被拒」时接住的那一句——
    // 发起那一下服务器会再预检一遍（规格 RL-36），两次之间状态可能变了。
    case "deploy_binding_disabled":
      return { title: "这条绑定已停用", detail: "恢复之后才能发布。停用和恢复只有管理员能做。" };
    case "deploy_release_in_flight":
      // 发起（规格 RL-37）和移除绑定（规格 RL-23）共用这一个码：两处都说到。
      return {
        title: "有发布还在跑",
        detail:
          "这个工程或这台服务器上有一次发布还没有收场：等它收场再发；要移除这条绑定，也等这次发布收场。",
      };
    case "deploy_server_unreachable":
      // 规格 RL-35：连不上、平台没配部署钥匙、这台没填应用根目录，服务器并成同一个码（设计 06b「预检」），三样都说到。
      return {
        title: "连不上这台服务器",
        detail:
          "也可能是平台没有配齐：没有部署钥匙，或者这台服务器没有填应用根目录。管理员可以先点「验证连接」看是哪一种。",
      };
    case "deploy_declaration_invalid":
      return {
        title: "部署声明没有过",
        detail:
          "要发的提交里要有 nexus.deploy.json，写明启动命令和监听端口。改好、推进默认分支之后再发。",
      };
    case "deploy_nothing_to_rollback":
      return { title: "没有可回退的版本", detail: "这台服务器上没有上一次发成的提交。" };
    // 意见域的四个码（docs/spec/feedback.md 错误码表，第 8 片前半接进来，2026-12-03 T-0094，设计 11「失败翻译」）。
    // 两个 409、一个 429、一个 422，都是预期内的失败：说清楚怎么办就好，不带请求号。
    // 不在待分拣是状态对不上的一种，同队列那四个码：服务器给了话就照它那句——它看得到这条意见此刻的状态（审查 D-08 的同一个道理）。
    case "feedback_not_pending":
      return {
        title: "这条意见不在待分拣",
        detail: saidByServer(failure, "它可能已经被别人处理过，或者提交人刚留了言。刷新后再看。"),
      };
    case "feedback_item_queued":
      // 提交人在已进队列的意见下追加留言（规格 FB-14）：话是「怎么办」，页面自己的。
      return {
        title: "意见已经在队列里",
        detail: "这条意见已经进了队列，不能再追加留言。有新情况请另提一条。",
      };
    case "feedback_rate_limited":
      // 秒数照服务器给的（details.retryAfterSeconds），页面不写死 60；提交和追加留言共用一个窗口（规格 FB-09）。
      return {
        title: "提得太快了",
        detail: `${lockoutDetail(details.retryAfterSeconds)}提交和追加留言共用同一个间隔。`,
      };
    case "feedback_text_blocked":
      // 接受时任务文本被检查件拦下（规格 FB-18）：意见没变、任务没入，命中的类型和次数由页面列在旁边。
      return {
        title: "任务说明被拦下了",
        detail: "内容里有像凭据的东西，没有入队，哪里都没有留下。改写后再试。",
      };
    case "network_error":
      return { title: "连不上服务器", detail: "检查网络，稍后重试。" };
  }
  if (failure.status >= 500)
    return {
      title: "服务器出了问题",
      detail: "带上下面的请求号找管理员。",
      requestId: failure.requestId,
    };
  return { title: "没有成功", detail: failure.message, requestId: failure.requestId };
}

/** 一次取数的结果里「失败」的那一支（lib/api.ts 的 Outcome 展开后的样子；这里不 import 它，免得两个文件互相引用）。 */
interface FailedOutcome {
  ok: false;
  failure: ApiFailure;
  details: FailureDetails;
}

/**
 * 几处取数里第一个失败的说明；都取到了、或者还没取回，是 null。
 * 2026-11-30（T-0050）：可见性面板要候选项和已选集合两处取数，哪一处失败了都在面板里说——
 * 取失败如实说，不显示成「还没有」。
 */
export function firstFailure(
  ...outcomes: readonly (FailedOutcome | { ok: true } | undefined)[]
): Explanation | null {
  for (const outcome of outcomes) {
    if (outcome !== undefined && !outcome.ok)
      return explainFailure(outcome.failure, outcome.details);
  }
  return null;
}

/** 浏览器根本没连上（后端没起、断网）：fetch 直接抛，没有状态码也没有响应体。 */
export const NETWORK_FAILURE: ApiFailure = {
  status: 0,
  code: "network_error",
  message: "连不上服务器",
  requestId: "unknown",
};
