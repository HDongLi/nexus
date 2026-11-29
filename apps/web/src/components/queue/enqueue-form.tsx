import { Button, Notice, SelectInput, TextArea, TextInput } from "@nexus/ui-kit";
import { Plus } from "lucide-react";
import { useReducer, useRef, type FormEvent } from "react";
import { api, callApi } from "../../lib/api.ts";
import {
  enqueueBody,
  enqueueFormError,
  enqueueReducer,
  initialEnqueueForm,
} from "../../lib/enqueue-form.ts";
import { explainFailure } from "../../lib/failure.ts";
import {
  inspectionHitsLine,
  PRIORITY_LABELS,
  PRIORITY_OPTIONS,
  type EnqueueResult,
} from "../../lib/queue.ts";
import { useDelayedFlag } from "../../lib/use-delayed-flag.ts";

export interface EnqueueFormProps {
  projectId: string;
  /** 入队成了：把带回的那条交给页面画出来（201 新建的、200 判重命中的都一样，规格 Q-59）。 */
  onEnqueued: (result: EnqueueResult) => void;
  onSessionExpired: () => void;
}

/**
 * 入队框（设计 05「页面」）：说明、优先级（缺省 normal）、判重键（折叠，可省）。
 * 状态机在 lib/enqueue-form.ts，这里只发事件、把请求的结果交回去。
 * 成功带回的那条由页面直接画出来；失败常显在框下面；全程不用浏览器原生的对话框。
 */
export function EnqueueForm({ projectId, onEnqueued, onSessionExpired }: EnqueueFormProps) {
  const [state, dispatch] = useReducer(enqueueReducer, undefined, initialEnqueueForm);
  const busy = useDelayedFlag(state.submitting);
  // 提交在途的标记：按钮已经点了不能点，这里当场拒绝第二次，不等界面重画。
  const inFlight = useRef(false);

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (inFlight.current) return;
    const invalid = enqueueFormError(state);
    if (invalid !== null) {
      dispatch({ type: "invalid", field: invalid.field, message: invalid.message });
      return;
    }
    const body = enqueueBody(state);
    inFlight.current = true;
    dispatch({ type: "submit" });
    const result = await callApi(() =>
      api.POST("/api/v1/projects/{projectId}/queue/tasks", {
        params: { path: { projectId } },
        body,
      }),
    );
    inFlight.current = false;
    if (!result.ok) {
      if (result.failure.code === "auth_required") {
        dispatch({ type: "settled" });
        onSessionExpired();
        return;
      }
      const explanation = explainFailure(result.failure, result.details);
      // 安检拦下（422）：除了那句话，命中的类型和次数也常显在框下面（规格 Q-09、Q-57）。
      if (result.failure.code === "queue_text_blocked") {
        dispatch({
          type: "blocked",
          explanation,
          hits: result.details.hits ?? [],
        });
        return;
      }
      dispatch({ type: "failed", explanation });
      return;
    }
    onEnqueued(result.data);
    dispatch({ type: "succeeded", hits: result.data.inspection?.hits });
  };

  const redacted = state.redacted;

  return (
    <form onSubmit={(event) => void submit(event)} noValidate className="space-y-4">
      {redacted !== null ? (
        // 脱敏常显：库里是脱敏版、画的是脱敏版，这一条跟着这次入队常驻，到下一次提交才换。
        <Notice tone="info" title={`已自动脱敏 ${String(redacted)} 项`}>
          说明里有像凭据的内容。入队的是脱敏版，原样哪里都没有留下。
        </Notice>
      ) : null}
      {state.failure !== null ? (
        <Notice tone="error" title={state.failure.title} requestId={state.failure.requestId}>
          {state.failure.detail}
          {state.blockedHits !== null ? (
            <p>
              命中：
              {state.blockedHits.length > 0
                ? inspectionHitsLine(state.blockedHits)
                : "服务器没有说明命中了什么"}
            </p>
          ) : null}
        </Notice>
      ) : null}
      <TextArea
        label="任务说明"
        rows={4}
        value={state.text}
        placeholder="要它做什么。派发后这段话原样交给代理。"
        error={state.invalid?.field === "text" ? state.invalid.message : undefined}
        onChange={(event) => dispatch({ type: "edit", field: "text", value: event.target.value })}
      />
      <div className="flex flex-wrap items-start gap-4">
        <div className="w-40">
          <SelectInput
            label="优先级"
            value={state.priority}
            onChange={(event) =>
              dispatch({
                type: "priority",
                value: event.target.value as (typeof PRIORITY_OPTIONS)[number],
              })
            }
          >
            {PRIORITY_OPTIONS.map((priority) => (
              <option key={priority} value={priority}>
                {PRIORITY_LABELS[priority]}
              </option>
            ))}
          </SelectInput>
        </div>
        <div className="min-w-48 flex-1">
          <details className="rounded-control border border-border px-3 py-2">
            <summary className="cursor-pointer text-ink-2">判重键（可省）</summary>
            <div className="pt-3">
              <TextInput
                label="判重键"
                value={state.dedupeKey}
                autoCapitalize="none"
                autoComplete="off"
                spellCheck={false}
                placeholder="例如：发布-2026-11-29"
                hint="同一个工程里，没收场的任务中键相同的就是同一件活：不会重复入队，带回已有的那条。"
                error={state.invalid?.field === "dedupeKey" ? state.invalid.message : undefined}
                onChange={(event) =>
                  dispatch({ type: "edit", field: "dedupeKey", value: event.target.value })
                }
              />
            </div>
          </details>
        </div>
        {/* 上边距对齐标签加间距那一行的高度：按钮和旁边两个输入框齐平。 */}
        <Button
          type="submit"
          disabled={state.submitting}
          aria-busy={state.submitting}
          className="mt-7"
        >
          <Plus />
          {busy ? "正在入队…" : "入队"}
        </Button>
      </div>
    </form>
  );
}
