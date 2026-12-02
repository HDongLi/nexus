import type { ApiFailure, CallResult } from "@nexus/api-client";
import { Button, ConfirmButton, ItemAvatar, Notice, StatusBadge } from "@nexus/ui-kit";
import { useEffect, useRef, useState } from "react";
import { api, callApi, type Outcome } from "../../lib/api.ts";
import {
  REMOVE_TITLE,
  UNAVAILABLE_HINT,
  adapterLabel,
  assistantLetter,
  availabilityInfo,
  probeInfo,
  removeArmedText,
  type AssistantConfig,
  type ProbeNote,
} from "../../lib/assistants.ts";
import { explainFailure, type Explanation, type FailureDetails } from "../../lib/failure.ts";
import { useExpireSession } from "../../lib/session.ts";
import { useDelayedFlag } from "../../lib/use-delayed-flag.ts";
import { AssistantDialog } from "./assistant-dialog.tsx";

export interface AssistantRowProps {
  assistant: AssistantConfig;
  /** 编辑存成了：清单缓存里那一条跟着换。 */
  onChanged: (next: AssistantConfig) => void;
  /** 设为默认成了：清单里只有它带默认。 */
  onDefault: (next: AssistantConfig) => void;
  /** 移除成了：清单里这一行消失。 */
  onRemoved: (id: string) => void;
}

/** 行上的动作：失败按它记（同服务器卡，2026-11-30 审查 D-10）。 */
type Action = "probe" | "default" | "remove";
const ACTION_LABEL: Record<Action, string> = {
  probe: "试一下",
  default: "设为默认",
  remove: "移除",
};

/**
 * 助手清单的一行（设计 04b「页面」，2026-12-02 T-0069）：头像字、名字、「默认」徽章、种类；右边此刻能不能用的徽章；
 * 动作行「编辑」「试一下」「设为默认」（自己已是默认就不画）「移除」（两步确认）；结果条常显在行内。
 * 失败按动作记账：同一个动作再做一次才顶掉它上一次的提示，别的动作的失败留着。
 * 「试一下」的结果不持久化：刷新就没了（设计 04b）。探测至多 30 秒，前端不自己提前放弃——
 * 人切走页面时这一行卸载，结果回来也没人看，就不再改状态；请求本身不打断（服务器到点自己收进程，打断也停不下它）。
 */
export function AssistantRow({ assistant, onChanged, onDefault, onRemoved }: AssistantRowProps) {
  const expire = useExpireSession();
  const [probing, setProbing] = useState(false);
  const [defaulting, setDefaulting] = useState(false);
  const [removing, setRemoving] = useState(false);
  const defaultBusy = useDelayedFlag(defaulting);
  const [removeArmed, setRemoveArmed] = useState(false);
  const [note, setNote] = useState<ProbeNote | null>(null);
  const [failures, setFailures] = useState<Partial<Record<Action, Explanation>>>({});
  const [editOpen, setEditOpen] = useState(false);
  // 在途的标记：和界面上的锁分开，请求还没回来时第二次点击当场拒绝，不等界面重画。
  const inFlight = useRef(false);
  // 卸载之后不再改状态。
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const fail = (action: Action, failure: ApiFailure, details: FailureDetails): void =>
    setFailures((current) => ({ ...current, [action]: explainFailure(failure, details) }));
  const clear = (action: Action): void =>
    setFailures((current) => {
      const next = { ...current };
      delete next[action];
      return next;
    });

  /** 发管理员的请求：会话没了送回登录页。 */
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

  /** 一个请求在途时整行锁住：三个动作不对着同一行交叉。 */
  const begin = (): boolean => {
    if (inFlight.current) return false;
    inFlight.current = true;
    return true;
  };
  const settle = (): void => {
    inFlight.current = false;
    if (!mounted.current) return;
    setProbing(false);
    setDefaulting(false);
    setRemoving(false);
  };

  /** 试一下（设计 04b 待裁点 10）：按钮点一下，它什么都不改；结果常显在行内。 */
  const probe = async (): Promise<void> => {
    if (!begin()) return;
    setProbing(true);
    setNote(null);
    clear("probe");
    const result = await send(() =>
      api.POST("/api/v1/assistants/{assistantId}/probe", {
        params: { path: { assistantId: assistant.id } },
      }),
    );
    settle();
    if (result === null || !mounted.current) return;
    // 探测失败不走错误码：200 加 ok 假加一句人话，也是一种「结果」，不是失败提示。
    if (result.ok) {
      setNote(probeInfo(result.data));
      return;
    }
    fail("probe", result.failure, result.details);
  };

  /** 设为默认：服务器一条事务里先清后立。成了把接口回的那条交给页面，清单里只有它带默认。 */
  const makeDefault = async (): Promise<void> => {
    if (!begin()) return;
    setDefaulting(true);
    clear("default");
    const result = await send(() =>
      api.PATCH("/api/v1/assistants/{assistantId}", {
        params: { path: { assistantId: assistant.id } },
        body: { isDefault: true },
      }),
    );
    settle();
    if (result === null || !mounted.current) return;
    if (result.ok) {
      onDefault(result.data.assistant);
      return;
    }
    fail("default", result.failure, result.details);
  };

  const remove = async (): Promise<void> => {
    if (!begin()) return;
    setRemoving(true);
    setRemoveArmed(false);
    clear("remove");
    const result = await send(() =>
      api.DELETE("/api/v1/assistants/{assistantId}", {
        params: { path: { assistantId: assistant.id } },
      }),
    );
    settle();
    if (result === null || !mounted.current) return;
    if (result.ok) {
      onRemoved(assistant.id);
      return;
    }
    // 还有会话在用（sessions_assistant_in_use）之类的拒绝：原因常显在这一行，这一行还在。
    fail("remove", result.failure, result.details);
  };

  const availability = availabilityInfo(assistant.available);
  // 一个请求在途时整行锁住：三个动作不对着同一行交叉（探测至多 30 秒，这时编辑也会让结果和配置对不上）。
  const locked = probing || defaulting || removing;
  const notes: { action: string; failure: Explanation }[] = [];
  for (const action of ["probe", "default", "remove"] as const) {
    const failure = failures[action];
    if (failure !== undefined) notes.push({ action: ACTION_LABEL[action], failure });
  }

  return (
    <li className="rounded-control px-3 py-2">
      <div className="flex flex-wrap items-center gap-3">
        <ItemAvatar letter={assistantLetter(assistant.name)} />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="truncate text-ui font-medium text-foreground">{assistant.name}</span>
            {assistant.isDefault ? (
              <StatusBadge tone="neutral" className="shrink-0">
                默认
              </StatusBadge>
            ) : null}
          </div>
          <div className="text-caption text-ink-3">{adapterLabel(assistant.adapter)}</div>
        </div>
        <StatusBadge tone={availability.tone} className="shrink-0">
          {availability.label}
        </StatusBadge>
        {/* 找不到命令：单独一行说怎么办（设计 04b「页面」）。不塞在徽章那一块里：窄屏下长句不折行会把整行撑宽。 */}
        {assistant.available ? null : (
          <p className="w-full text-caption text-ink-3">{UNAVAILABLE_HINT}</p>
        )}
        {/* 四个按钮放不下窄屏：窄屏整行折到名字下面（md 断点与侧栏抽屉一致），宽屏靠右站成一排。 */}
        <div className="flex w-full flex-wrap items-center gap-1.5 md:ml-auto md:w-auto">
          <Button variant="ghost" size="sm" disabled={locked} onClick={() => setEditOpen(true)}>
            编辑
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={locked}
            aria-busy={probing}
            onClick={() => void probe()}
          >
            {probing ? "正在试…" : "试一下"}
          </Button>
          {assistant.isDefault ? null : (
            <Button
              variant="ghost"
              size="sm"
              disabled={locked}
              aria-busy={defaulting}
              onClick={() => void makeDefault()}
            >
              {defaultBusy ? "正在设…" : "设为默认"}
            </Button>
          )}
          <ConfirmButton
            size="sm"
            // 红字只在平时给（同服务器卡）：确认态换成 destructive 变体，红字的类名会盖掉它的白字。
            {...(removeArmed ? {} : { className: "text-destructive" })}
            disabled={locked}
            onConfirm={() => void remove()}
            onArm={() => setRemoveArmed(true)}
            onReset={() => setRemoveArmed(false)}
            confirmLabel="再点一次确认"
            confirmTitle={REMOVE_TITLE}
          >
            移除
          </ConfirmButton>
        </div>
      </div>

      {/* 移除的第一下之后：后果在行内常显，不只在悬停标题里（设计 04b「页面」）。 */}
      {removeArmed ? (
        <Notice tone="info" title="移除之前" className="mt-2">
          {removeArmedText()}
        </Notice>
      ) : null}

      {/* 结果条：试一下的结果常显；别的动作的失败各记各的，也在这里常显。 */}
      {note ? (
        <Notice tone={note.tone} title={note.title} className="mt-2">
          {note.detail}
        </Notice>
      ) : null}
      {notes.map(({ action, failure }) => (
        <Notice
          key={action}
          tone="error"
          title={`${action}没有成：${failure.title}`}
          requestId={failure.requestId}
          className="mt-2"
        >
          {failure.detail}
        </Notice>
      ))}

      {editOpen ? (
        <AssistantDialog
          mode="edit"
          assistant={assistant}
          onClose={() => setEditOpen(false)}
          onSaved={(next) => {
            setEditOpen(false);
            onChanged(next);
          }}
          onSessionExpired={() => {
            setEditOpen(false);
            expire();
          }}
        />
      ) : null}
    </li>
  );
}
