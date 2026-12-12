import type { ApiFailure } from "@nexus/api-client";
import type { Outcome } from "./api.ts";
import type {
  CreateTopologyNodeInput,
  FunctionalRole,
  FunctionalTopologyNode,
} from "./agent-topology-types.ts";
import { explainFailure, type Explanation, type FailureDetails } from "./failure.ts";
import { codepointLength } from "./portal.ts";

/**
 * 职能节点表单草稿校验与 `modules/agent-topology` 专属错误码翻译（2026-12-11 T-0130，铁律 6、设计 §4.1 & §5.3）。
 * 独立放在 `lib/agent-topology-failure.ts` 内，零触碰 `lib/failure.ts` 以严守 `T-0130` `scope` 与单文件 <= 300 行红线。
 */

export interface TopologyNodeDraft {
  name: string;
  functionalRole: FunctionalRole;
  domainCategory: string;
  charterPrompt: string;
  skillsText: string;
  hostProjectId: string;
  responseSlaSecondsText: string;
  enabled: boolean;
  sortOrderText: string;
}

export interface TopologyNodeFieldErrors {
  name?: string;
  domainCategory?: string;
  charterPrompt?: string;
  skillsText?: string;
  responseSlaSeconds?: string;
  sortOrder?: string;
}

export const EMPTY_TOPOLOGY_NODE_DRAFT: TopologyNodeDraft = {
  name: "",
  functionalRole: "executive",
  domainCategory: "",
  charterPrompt: "",
  skillsText: "",
  hostProjectId: "",
  responseSlaSecondsText: "",
  enabled: true,
  sortOrderText: "0",
};

export function draftFromFunctionalNode(node: FunctionalTopologyNode): TopologyNodeDraft {
  return {
    name: node.name,
    functionalRole: node.functionalRole,
    domainCategory: node.domainCategory,
    charterPrompt: node.charterPrompt,
    skillsText: node.inheritedSkills.join(", "),
    hostProjectId: node.hostProjectId ?? "",
    responseSlaSecondsText: node.responseSlaSeconds === null ? "" : String(node.responseSlaSeconds),
    enabled: node.enabled,
    sortOrderText: String(node.sortOrder),
  };
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** 将逗号、顿号或换行分隔的能力标签文本去重保序解析为 string[]。 */
export function parseSkillInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,，\n]+/)) {
    const trimmed = part.trim();
    if (trimmed === "" || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export type ParseTopologyNodeDraftResult =
  | { ok: true; value: CreateTopologyNodeInput }
  | { ok: false; errors: TopologyNodeFieldErrors };

export function parseTopologyNodeDraft(draft: TopologyNodeDraft): ParseTopologyNodeDraftResult {
  const errors: TopologyNodeFieldErrors = {};
  const name = draft.name.trim();
  if (name === "") {
    errors.name = "请填写职能节点名称。";
  } else if (hasControlChar(draft.name)) {
    errors.name = "职能节点名称不能包含控制字符或换行。";
  } else if (codepointLength(name) > 80) {
    errors.name = "职能节点名称最多 80 个字符。";
  }

  const domainCategory = draft.domainCategory.trim();
  if (hasControlChar(draft.domainCategory)) {
    errors.domainCategory = "负责业务域不能包含控制字符或换行。";
  } else if (codepointLength(domainCategory) > 32) {
    errors.domainCategory = "负责业务域最多 32 个字符。";
  }

  const charterPrompt = draft.charterPrompt.trim();
  if (draft.charterPrompt.includes("\u0000")) {
    errors.charterPrompt = "职责宪章摘要不能包含空字符。";
  } else if (codepointLength(charterPrompt) > 4_000) {
    errors.charterPrompt = "职责宪章摘要最多 4000 个字符。";
  }

  const skills = parseSkillInput(draft.skillsText);
  if (skills.length > 32) {
    errors.skillsText = "单个节点最多声明 32 项公共能力标签。";
  } else if (skills.some((s) => hasControlChar(s) || codepointLength(s) > 64)) {
    errors.skillsText = "每项能力标签最多 64 个字符且不能包含控制字符。";
  }

  const slaRaw = draft.responseSlaSecondsText.trim();
  let responseSlaSeconds: number | null = null;
  if (slaRaw !== "") {
    const parsedSla = /^\d+$/.test(slaRaw) ? Number(slaRaw) : Number.NaN;
    if (!Number.isInteger(parsedSla) || parsedSla < 60 || parsedSla > 86_400) {
      errors.responseSlaSeconds = "岗位接球时限须为 60 到 86400 之间的整数秒（留空表示不设）。";
    } else {
      responseSlaSeconds = parsedSla;
    }
  }

  const orderRaw = draft.sortOrderText.trim();
  const sortOrder = /^-?\d+$/.test(orderRaw) ? Number(orderRaw) : Number.NaN;
  if (!Number.isInteger(sortOrder) || sortOrder < -10_000 || sortOrder > 10_000) {
    errors.sortOrder = "排序权重须为 -10000 到 10000 之间的整数。";
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      name,
      functionalRole: draft.functionalRole,
      domainCategory,
      charterPrompt,
      inheritedSkills: skills,
      hostProjectId: draft.hostProjectId === "" ? null : draft.hostProjectId,
      responseSlaSeconds,
      enabled: draft.enabled,
      sortOrder,
    },
  };
}

function readCyclePathFromDetails(
  details: FailureDetails,
  nodeNames?: ReadonlyMap<string, string>,
): string | null {
  const raw = (details as Record<string, unknown>).cyclePath;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const labels = raw
    .filter((item): item is string => typeof item === "string")
    .map((id) => nodeNames?.get(id) ?? id);
  return labels.length > 0 ? labels.join(" → ") : null;
}

export function explainTopologyFailure(
  failure: ApiFailure,
  details: FailureDetails = {},
  nodeNames?: ReadonlyMap<string, string>,
): Explanation {
  switch (failure.code) {
    case "topology_node_name_taken":
      return {
        title: "职能节点名称已被占用",
        detail: "全系统职能节点名称不区分大小写唯一，请更换一个名称再试。",
      };
    case "topology_project_node_immutable":
      return {
        title: "在册工程叶子不可直接编辑或删除",
        detail: "工程节点由平台在册工程自动实时物化，无需也不可通过职能节点接口增删改。",
      };
    case "topology_self_loop_forbidden":
      return { title: "禁止自环连线", detail: "拓扑节点不能与自身建立连线。" };
    case "topology_project_cannot_supervise":
      return {
        title: "工程叶子不可作为管辖起点",
        detail: "在册工程节点严格作为纵向管辖树叶子，不能作为管辖继承边的起点。",
      };
    case "topology_invalid_collaboration_endpoints":
      return {
        title: "横向协同端点不合法",
        detail: "横向协同边至少一端须为跨工程职能节点，禁止两个工程叶子直接私连。",
      };
    case "topology_edge_duplicate":
      return {
        title: "已存在相同类型的拓扑连线",
        detail: "该对节点之间已存在相同类型的管辖或协同连线，请勿重复添加。",
      };
    case "topology_relation_conflict":
      return {
        title: "纵横关系正交互斥",
        detail: failure.message || "同一对节点不能同时存在纵向管辖继承路径与平级横向协同连线。",
      };
    case "topology_cycle_detected": {
      const chain = readCyclePathFromDetails(details, nodeNames);
      return {
        title: "违反有向无环图不变量（检测到管辖环路）",
        detail:
          chain !== null
            ? `新增管辖连线将形成有向环路：${chain}。请调整连线方向。`
            : failure.message || "新增管辖连线将形成有向环路，请调整连线方向。",
        requestId: failure.requestId,
      };
    }
    case "topology_max_depth_exceeded":
      return {
        title: "超出 4 层节点管辖深度上限",
        detail:
          failure.message ||
          "组织拓扑纵向管辖树最多允许 4 层节点（等价 3 跳纵向管辖边），请精简层级后再试。",
        requestId: failure.requestId,
      };
    case "topology_hop_limit_exceeded":
      return {
        title: "派单跳数触发硬熔断（hop > 3）",
        detail: "单次受控派单纵向跳数不得超过 3 跳（hop ≤ 3），请收敛协作路径后再派发。",
        requestId: failure.requestId,
      };
    case "topology_node_disabled":
      return {
        title: "派单涉及已停用的职能节点",
        detail: "派单起点或终点当前处于停用状态，请先在「节点属性」中启用该节点。",
      };
    case "topology_edge_required":
      return {
        title: "两端之间缺少直接拓扑连线",
        detail: "受控派单必须沿已建立的管辖继承边或横向协同边投递，请先在「拓扑连线」中建立连线。",
      };
    case "topology_speech_act_not_allowed":
      return {
        title: "言行步违反 8×8 矩阵或拓扑方向切片",
        detail:
          failure.message ||
          "所选言行步在当前拓扑连线方向（向下 / 向上 / 平级）下不被允许，请改选合法言行步。",
        requestId: failure.requestId,
      };
    case "topology_target_missing_host_project":
    case "topology_host_project_not_found":
      return {
        title: "目标职能节点未绑定有效宿主工程",
        detail:
          "向职能节点派单时，该职能节点必须在「节点属性」中绑定一个存活的承载宿主工程以接收队列任务。",
      };
    case "topology_text_blocked":
      return {
        title: "内容被凭据安检拦截",
        detail: "职责宪章或派单目标中包含疑似密钥或敏感凭据的内容，未写入系统。请脱敏改写后重试。",
      };
    default:
      return explainFailure(failure, details);
  }
}

export function topologyOutcomeFailureOf<T>(
  outcome: Outcome<T> | undefined,
  nodeNames?: ReadonlyMap<string, string>,
): Explanation | null {
  if (outcome === undefined || outcome.ok) return null;
  const explained = explainTopologyFailure(outcome.failure, outcome.details, nodeNames);
  if (
    explained.requestId === undefined &&
    outcome.failure.status >= 500 &&
    outcome.failure.requestId !== "unknown"
  ) {
    return { ...explained, requestId: outcome.failure.requestId };
  }
  return explained;
}
