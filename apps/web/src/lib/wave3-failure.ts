import type { ApiFailure } from "@nexus/api-client";
import type { Outcome } from "./api.ts";
import { explainFailure, waitingTime, type Explanation, type FailureDetails } from "./failure.ts";

/**
 * Wave 3 三大研发治理域（Stalker 球权雷达、文献馆、控制芯核）统一错误码翻译（2026-12-11 T-0122，铁律 6）。
 * 认识的业务码给出明确原因与下一步做法；其余交由全站 explainFailure 统一处理，零触碰超 300 行的 failure.ts。
 */

function serverOrOwn(failure: ApiFailure, fallback: string): string {
  const trimmed = failure.message.trim();
  return trimmed === "" ? fallback : trimmed;
}

export function explainWave3Failure(
  failure: ApiFailure,
  details: FailureDetails = {},
): Explanation {
  switch (failure.code) {
    // ---- modules/stalker ----
    case "stalker_forbidden":
      return {
        title: "权限不够",
        detail: serverOrOwn(
          failure,
          "仅系统管理员或本工程管理员可执行该权威言行步，请联系对应管理员处理。",
        ),
      };
    case "stalker_already_terminal":
      return {
        title: "事项已封存结案",
        detail: "该事项已抵达宣告封存终态，轨迹不可篡改；如有新诉求请另开新周期事项。",
      };
    case "stalker_illegal_transition":
      return {
        title: "言行步违反 8×8 矩阵约束",
        detail: serverOrOwn(failure, "当前状态不允许跳转到目标言行步，请按法定下句集合推进。"),
      };
    case "stalker_unauthorized_direction":
      return {
        title: "组织权威方向不匹配",
        detail: serverOrOwn(failure, "该言行步要求的组织方向切片与当前操作权限不符。"),
      };
    case "stalker_query_limit_exceeded":
      return {
        title: "连续提问已达 2 次上限",
        detail: "连问守卫已满（k = 2），请改为带候选方案向上请示，或直接提交客观事实汇报。",
      };
    case "stalker_hop_limit_exceeded":
      return {
        title: "纵向流转跳数已达上限",
        detail: "该事项转呈或返工跳数已触及守卫上限，请直接完成履约汇报或由上级宣告收口。",
      };
    case "stalker_pledge_requires_deadline":
      return {
        title: "立约承诺必须指定死线",
        detail: "进入承诺态时必须提供晚于当前时间的明确截止时间。",
      };

    // ---- modules/literature ----
    case "literature_forbidden":
      return {
        title: "权限不够",
        detail: serverOrOwn(failure, "仅系统管理员或本工程管理员有权对该案卷标注现实反馈。"),
      };
    case "literature_token_name_taken":
      return {
        title: "同一信号源下令牌名称已被占用",
        detail: "同一信号源内令牌名称不区分大小写唯一，请换一个名称再试。",
      };
    case "literature_text_blocked":
      return {
        title: "内容被凭据安检拦截",
        detail: "文本中包含疑似密钥或敏感凭据的内容，未写入文献馆。请脱敏改写后重试。",
      };
    case "literature_token_invalid":
      return {
        title: "信号源令牌无效",
        detail: "该 Bearer 令牌不存在、已轮换或已吊销，请核对最新签发的令牌。",
      };
    case "literature_source_mismatch":
      return {
        title: "信号源标识与令牌不匹配",
        detail: "请求携带的信号源标识与当前令牌绑定的信号源不一致。",
      };
    case "literature_payload_too_large":
      return {
        title: "上报载荷超出大小上限",
        detail: "单条信号载荷不得超过 256 KiB。",
      };
    case "literature_rate_limited":
      return {
        title: "信号源配额已达上限",
        detail: `触发分钟或每日配额限制，请${waitingTime(details.retryAfterSeconds)}再试。`,
      };

    // ---- modules/cybernetics ----
    case "cybernetics_gateway_approval_mandatory":
      return {
        title: "网关路由规则强制人工确认",
        detail: "修改 AI 网关模型路由表的规则受数据库级约束保护，必须保留人工两步确认。",
      };
    case "cybernetics_approval_in_flight":
      return {
        title: "该节点与能力已有在途路由切换确认单",
        detail: serverOrOwn(
          failure,
          "同一目标节点与能力存在待确认或下发中的确认单，请先批准或驳回现有确认单。",
        ),
      };
    case "cybernetics_approval_not_pending":
      return {
        title: "确认单已不在待确认状态",
        detail: serverOrOwn(
          failure,
          "该路由切换确认单正在下发或已由其他管理员裁决，刷新列表可查看最新状态。",
        ),
      };
    case "cybernetics_route_rejected":
      return {
        title: "目标节点拒绝了该模型路由配置",
        detail: serverOrOwn(
          failure,
          "目标节点校验未通过（如模型不在供应商目录中），确认单已安全退回待确认态。",
        ),
      };
    case "cybernetics_dispatch_failed":
      return {
        title: "跨面下发目标节点未成功",
        detail: serverOrOwn(
          failure,
          "目标生产节点暂不可达或签名通道异常，确认单已安全退回待确认态，网络恢复后可再次批准重试。",
        ),
        requestId: failure.requestId,
      };
    case "cybernetics_text_blocked":
      return {
        title: "提交文本被凭据安检拦截",
        detail: "说明或备注中包含疑似凭据的文本，请移除敏感内容后再提交。",
      };
  }
  return explainFailure(failure, details);
}

/** 将 Outcome 失败分支翻为行内常显的 Explanation；成功或尚未返回时为 null。 */
export function outcomeFailureOf<T>(outcome: Outcome<T> | undefined): Explanation | null {
  if (outcome === undefined || outcome.ok) return null;
  const explained = explainWave3Failure(outcome.failure, outcome.details);
  if (
    explained.requestId === undefined &&
    outcome.failure.status >= 500 &&
    outcome.failure.requestId !== "unknown"
  ) {
    return { ...explained, requestId: outcome.failure.requestId };
  }
  return explained;
}
