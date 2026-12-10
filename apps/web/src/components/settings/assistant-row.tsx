import type { ApiFailure, CallResult } from "@nexus/api-client";
import { Button, ConfirmButton, ItemAvatar, Notice, StatusBadge } from "@nexus/ui-kit";
import { useEffect, useRef, useState } from "react";
import { api, callApi, type Outcome } from "../../lib/api.ts";
import {
  REMOVE_TITLE,
  adapterLabel,
  assistantLetter,
  availabilityInfo,
  probeInfo,
  removeArmedText,
  unavailableHint,
  type AssistantConfig,
  type ProbeNote,
} from "../../lib/assistants.ts";
import { explainFailure, type Explanation, type FailureDetails } from "../../lib/failure.ts";
import { useExpireSession } from "../../lib/session.ts";
import { useDelayedFlag } from "../../lib/use-delayed-flag.ts";
import { AssistantDialog } from "./assistant-dialog.tsx";

export interface AssistantRowProps {
  assistant: AssistantConfig;
  onChanged: (next: AssistantConfig) => void;
  onDefault: (next: AssistantConfig) => void;
  onRemoved: (id: string) => void;
}

type Action = "probe" | "default" | "remove";
const ACTION_LABEL: Record<Action, string> = {
  probe: "试一下",
  default: "设为默认",
  remove: "移除",
};

/**
 * 助手清单的一行（设计 04b 2026-12-02 T-0069；2026-12-10 T-0114 适配 OpenHands 种类与常驻服务在线态展示）。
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
  const inFlight = useRef(false);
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
    if (result.ok) {
      setNote(probeInfo(result.data));
      return;
    }
    fail("probe", result.failure, result.details);
  };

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
    fail("remove", result.failure, result.details);
  };

  const availability = availabilityInfo(assistant.available, assistant.adapter);
  const locked = probing || defaulting || removing;
  const notes: { action: string; failure: Explanation }[] = [];
  for (const action of ["probe", "default", "remove"] as const) {
    const failure = failures[action];
    if (failure !== undefined) notes.push({ action: ACTION_LABEL[action], failure });
  }
  const skillCount = assistant.skills?.length ?? 0;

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
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-caption text-ink-3">
            <span>{adapterLabel(assistant.adapter)}</span>
            {assistant.model !== "" ? <span>· {assistant.model}</span> : null}
            {assistant.adapter === "openhands" && skillCount > 0 ? (
              <span>· 技能 {String(skillCount)} 项</span>
            ) : null}
          </div>
        </div>
        <StatusBadge tone={availability.tone} className="shrink-0">
          {availability.label}
        </StatusBadge>
        {assistant.available ? null : (
          <p className="w-full text-caption text-ink-2">{unavailableHint(assistant.adapter)}</p>
        )}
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

      {removeArmed ? (
        <Notice tone="info" title="移除之前" className="mt-2">
          {removeArmedText()}
        </Notice>
      ) : null}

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
