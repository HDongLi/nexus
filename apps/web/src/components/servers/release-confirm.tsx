import { Button, Notice } from "@nexus/ui-kit";
import { X } from "lucide-react";
import type { ReactNode } from "react";
import type { Outcome } from "../../lib/api.ts";
import {
  MIGRATIONS_NONE,
  MIGRATIONS_UNAVAILABLE,
  reasonSentence,
  shortReleaseCommit,
  type PreflightMode,
} from "../../lib/deploy.ts";
import type { PreflightBody } from "../../lib/deploy.ts";
import { explainFailure } from "../../lib/failure.ts";
import { formatLocalTime } from "../../lib/time.ts";

/** 一行「标签 值」：标签三级的墨，值一级的。 */
function Line({ label, children }: { label: string; children: ReactNode }) {
  return (
    <p className="flex flex-wrap items-baseline gap-x-2">
      <span className="text-ink-3">{label}</span>
      <span className="min-w-0 break-words text-foreground">{children}</span>
    </p>
  );
}

function Commit({ commit, title }: { commit: string; title?: string }) {
  return (
    <code title={title ?? commit} className="rounded-md bg-card px-1.5 py-0.5 font-mono">
      {shortReleaseCommit(commit)}
    </code>
  );
}

export interface ReleaseConfirmProps {
  mode: PreflightMode;
  /** 预检的结果：还没回是 undefined；取失败是失败的那一支。 */
  outcome: Outcome<PreflightBody> | undefined;
  /** 人把卡收起来（按钮复原之后卡常驻，收不收由人定）。 */
  onClose: () => void;
}

/**
 * 预检卡（规格 RL-35、RL-66、RL-67；设计 06b「页面」，2026-11-30 T-0053）：点第一下「发布」或「回退」时在行下展开，
 * 常驻、不随按钮复原而收起。里面是要发的提交（前七位、标题、时间）、这台上的提交、迁移的预告、不能发的原因逐条。
 * 回退的卡多两句（规格 RL-56）：会关掉这条绑定的自动发布、已经执行的迁移不倒退。
 * 取数不在这里（use-deploy-data.ts 的 usePreflight）：预检在取的时候按钮按住不复原，结果到了才起算复原的计时（8 秒）。
 */
export function ReleaseConfirm({ mode, outcome, onClose }: ReleaseConfirmProps) {
  const rollback = mode === "rollback";
  return (
    <section
      aria-label={rollback ? "回退确认" : "发布确认"}
      className="mt-2 space-y-1.5 rounded-control border border-border bg-fill px-3 py-2.5"
    >
      <div className="flex items-center justify-between gap-2">
        <p className="font-medium">{rollback ? "回退之前" : "发布之前"}</p>
        <Button variant="ghost" size="icon-sm" aria-label="收起确认卡" onClick={onClose}>
          <X />
        </Button>
      </div>
      {outcome === undefined ? (
        <p className="text-ink-2">正在预检……（连一下服务器，至多 10 秒）</p>
      ) : !outcome.ok ? (
        <Notice
          tone="error"
          title={`${rollback ? "回退" : "发布"}预检没有成`}
          requestId={explainFailure(outcome.failure, outcome.details).requestId}
        >
          {explainFailure(outcome.failure, outcome.details).detail}
        </Notice>
      ) : (
        <PreflightView preflight={outcome.data.preflight} rollback={rollback} />
      )}
    </section>
  );
}

function PreflightView({
  preflight,
  rollback,
}: {
  preflight: PreflightBody["preflight"];
  rollback: boolean;
}) {
  const pending = preflight.pendingMigrations;
  return (
    <div className="space-y-1.5">
      <Line label={rollback ? "要换回的提交" : "要发的提交"}>
        {preflight.commit === "" ? (
          rollback ? (
            "没有可回退的提交"
          ) : (
            "读不出要发的提交"
          )
        ) : (
          <Commit commit={preflight.commit} />
        )}
        {preflight.subject !== "" ? <span className="ml-2">{preflight.subject}</span> : null}
        {preflight.committedAt !== "" ? (
          <span className="ml-2 text-caption text-ink-3">
            提交于{" "}
            <time dateTime={preflight.committedAt} title={preflight.committedAt}>
              {formatLocalTime(preflight.committedAt)}
            </time>
          </span>
        ) : null}
      </Line>
      <Line label={rollback ? "现在线上的提交" : "这台上的提交"}>
        {preflight.fromCommit === "" ? (
          "还没有发成过（这是第一次发布）"
        ) : (
          <Commit commit={preflight.fromCommit} />
        )}
      </Line>
      {/* 迁移的预告只有发布才算（回退不跑新的迁移，2026-11-30 截图实弹：回退卡里这一行只会是「算不出」）。 */}
      {rollback ? null : (
        <Line label="迁移">
          {pending === null
            ? MIGRATIONS_UNAVAILABLE
            : pending.length === 0
              ? MIGRATIONS_NONE
              : null}
        </Line>
      )}
      {pending !== null && pending.length > 0 ? (
        <ul className="list-disc pl-8 text-ink-2">
          {pending.map((name) => (
            <li key={name} className="break-all">
              {name}
            </li>
          ))}
        </ul>
      ) : null}
      {rollback ? (
        <div>
          <p className="text-ink-3">回退的后果</p>
          <ul className="list-disc pl-8">
            <li>会关掉这条绑定的自动发布</li>
            <li>已经执行的迁移不倒退</li>
          </ul>
        </div>
      ) : null}
      {preflight.deployable ? (
        <Notice tone="info" title={rollback ? "可以回退" : "预检通过，可以发布"}>
          {rollback
            ? "线上会换回上面那个提交。"
            : "线上会换成上面那个提交；健康检查不过时自动切回上一版。"}
        </Notice>
      ) : (
        <Notice tone="error" title={rollback ? "现在不能回退" : "现在不能发布"}>
          <ul className="list-disc pl-4">
            {preflight.reasons.map((reason) => (
              <li key={reason}>{reasonSentence(reason)}</li>
            ))}
          </ul>
        </Notice>
      )}
    </div>
  );
}
