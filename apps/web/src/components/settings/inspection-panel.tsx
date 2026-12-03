import type { CallResult } from "@nexus/api-client";
import { Notice, Panel } from "@nexus/ui-kit";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { api, callApi, type Outcome } from "../../lib/api.ts";
import { explainFailure } from "../../lib/failure.ts";
import {
  INSPECTION_POLL_MS,
  configFailureView,
  inspectionStatusKey,
  recordProjectId,
  type ActionFailure,
  type ConfigAction,
  type InspectionAction,
  type InspectionConfig as InspectionConfigData,
  type InspectionPatchBody,
  type InspectionStatusBody,
} from "../../lib/inspection.ts";
import { useExpireSession } from "../../lib/session.ts";
import { useEndpoint } from "../../lib/use-endpoint.ts";
import { InspectionConfig } from "./inspection-config.tsx";
import { InspectionRecent } from "./inspection-recent.tsx";
import { InspectionSelftest, type SelftestOutcome } from "./inspection-selftest.tsx";
import { InspectionStatusRow } from "./inspection-status.tsx";

/** 工程清单的缓存键：同工程清单页，两处读同一份缓存。 */
const projectsListKey: string[] = ["projects", "list"];

/** 栏头的一句说明（设计 12「页面」）。 */
export const PANEL_DESCRIPTION =
  "发给代理的消息先过一道安检：像凭据的内容会先脱敏再发，模型层只提示、不拦。这里看它的状态、改配置、跑自检。";
export const FETCH_FAILED_TITLE = "状态拉取失败";
const LOADING_TEXT = "正在取安检的状态……";
const UNAVAILABLE_TEXT = "状态没取到，这一块先不下结论。";

/**
 * 设置页的「安检」一栏（设计 12「页面」，2026-12-03 T-0096）：状态行、配置、自检、最近的记录四块。
 * 只有管理员才挂载它（路由那一层给非管理员挡板卡），管理请求都住在这里。
 *
 * 取数与节拍（规格 IN-34）：状态进页面取一次，之后每 10 秒一次——探活 60 秒一轮、改了地址或开关还会立刻探一次，
 * 页面跟着变的时延至多一个轮询间隔。改配置成功：先把响应里的 `config` 换进缓存让四块立刻重画，再作废重取
 * （同「助手」一栏）。自检成功：结果条常显，再作废重取（最近记录多一条自检）。
 * 状态取失败：错误条带请求号，四块都不下结论（不替服务器猜「关着」还是「开着」）。
 *
 * 事后问模型层的那条队列页面看不见：闸或模型层关掉之后排着的几条由平台直接丢掉、不问不记
 * （设计 12「实现后的勘误」的口径），所以这一栏不显示、也不承诺任何「还有几条在问」。
 */
export function InspectionPanel() {
  const queryClient = useQueryClient();
  const expire = useExpireSession();
  const status = useEndpoint(
    inspectionStatusKey,
    () => api.GET("/api/v1/inspection/status"),
    INSPECTION_POLL_MS,
  );
  // 工程清单只用来把记录里的工程编号对成名字：进页面取一次，不轮询。同工程清单页的键，两处读同一份缓存。
  const projects = useEndpoint(projectsListKey, () => api.GET("/api/v1/projects"));
  const [pending, setPending] = useState<InspectionAction | null>(null);
  // 在途的标记：和界面上的锁分开，请求还没回来时第二次点击当场拒绝，不等界面重画。
  const inFlight = useRef(false);

  /** 发管理员的请求：会话没了送回登录页、回 null。（函数声明：.tsx 里泛型箭头函数的 `<T>` 会被当成 JSX。） */
  async function send<T>(
    call: () => Promise<CallResult & { data?: T }>,
  ): Promise<Outcome<T> | null> {
    const result = await callApi(call);
    if (!result.ok && result.failure.code === "auth_required") {
      expire();
      return null;
    }
    return result;
  }
  const begin = (action: InspectionAction): boolean => {
    if (inFlight.current) return false;
    inFlight.current = true;
    setPending(action);
    return true;
  };
  const settle = (): void => {
    inFlight.current = false;
    setPending(null);
  };

  /** 响应里的配置换进缓存：四块立刻按它重画；探活那几样（在线、上次探活）要等紧跟着的重取。 */
  const writeConfig = (config: InspectionConfigData): void => {
    queryClient.setQueryData<Outcome<InspectionStatusBody>>(inspectionStatusKey, (old) => {
      if (old === undefined || !old.ok) return old;
      return { ok: true, data: { status: { ...old.data.status, config } } };
    });
  };

  /** 改配置：闸、模型层开关、小表单共用一条路由。回失败的样子就是没存上；回 null 是存上了（或会话没了）。 */
  const patchConfig = async (
    action: ConfigAction,
    body: InspectionPatchBody,
  ): Promise<ActionFailure | null> => {
    if (!begin(action)) return null;
    const result = await send(() => api.PATCH("/api/v1/inspection/config", { body }));
    settle();
    if (result === null) return null;
    if (result.ok) {
      writeConfig(result.data.config);
      void queryClient.invalidateQueries({ queryKey: inspectionStatusKey });
      return null;
    }
    return configFailureView(result.failure, result.details);
  };

  /** 自检：不通过不是请求失败，passed 假也是一种结果，走结果条。成了再作废重取。 */
  const runSelftest = async (): Promise<SelftestOutcome> => {
    if (!begin("selftest")) return null;
    const result = await send(() => api.POST("/api/v1/inspection/selftest"));
    settle();
    if (result === null) return null;
    if (result.ok) {
      void queryClient.invalidateQueries({ queryKey: inspectionStatusKey });
      return { result: result.data.selftest };
    }
    return { failure: explainFailure(result.failure, result.details) };
  };

  const failed = status.data !== undefined && !status.data.ok ? status.data : null;
  const failure = failed === null ? null : explainFailure(failed.failure, failed.details);
  // 请求号（规格 IN-33、设计 12「状态取失败…带请求号」）：状态这一条取不到，管理员自己无能为力，只能找人对日志——
  // 所以只要服务器给了请求号就显示，不像 explainFailure 那样只给 5xx 带；浏览器根本没连上时没有请求号，不显示一行「请求号 unknown」。
  const requestId =
    failed !== null && failed.failure.status > 0 && failed.failure.requestId !== "unknown"
      ? failed.failure.requestId
      : undefined;
  const current = status.data?.ok === true ? status.data.data.status : undefined;
  // 状态没取到时四块都不下结论：取的途中说正在取，取失败了说取不到。
  const placeholder =
    current === undefined ? (status.isPending ? LOADING_TEXT : UNAVAILABLE_TEXT) : null;
  const projectList = projects.data?.ok === true ? projects.data.data.projects : undefined;

  // 记录里冒出了清单里没有的工程（清单是进页面取的那一份，之后新建的工程不在里面）：为那个编号催一次清单重取，
  // 名字就对得上（2026-12-03 实弹：走查里同事的工程是页面开着时才建的，记录里显示成了编号的前八位）。
  // 每个编号只催一次：真对不上的（工程删了）不至于每 10 秒跟着轮询重取一遍。
  const askedRef = useRef(new Set<string>());
  useEffect(() => {
    if (current === undefined || projectList === undefined) return;
    const unknown = current.recent
      .map(recordProjectId)
      .filter(
        (id): id is string =>
          id !== undefined &&
          !projectList.some((project) => project.id === id) &&
          !askedRef.current.has(id),
      );
    if (unknown.length === 0) return;
    for (const id of unknown) askedRef.current.add(id);
    void queryClient.invalidateQueries({ queryKey: projectsListKey });
  }, [current, projectList, queryClient]);

  return (
    <Panel title="安检" aria-label="安检">
      <div className="space-y-6">
        <p className="text-ui text-ink-2">{PANEL_DESCRIPTION}</p>
        {/* 取失败如实说，不冒充「关着」「还没探」：状态没取到，四块都不下结论。 */}
        {failure !== null ? (
          <Notice tone="error" title={FETCH_FAILED_TITLE} requestId={requestId}>
            {failure.detail}
          </Notice>
        ) : null}
        <InspectionStatusRow status={current} placeholder={placeholder} />
        <InspectionConfig
          status={current}
          placeholder={placeholder}
          locked={pending !== null}
          saving={pending === "form"}
          onPatch={patchConfig}
        />
        <InspectionSelftest
          status={current}
          placeholder={placeholder}
          busy={pending === "selftest"}
          // 三个配置动作在途时自检也锁住（审查 T-0104 D-02）：同一份配置，一个在途就都别动。
          locked={pending !== null}
          onRun={runSelftest}
        />
        <InspectionRecent status={current} placeholder={placeholder} projects={projectList} />
      </div>
    </Panel>
  );
}
