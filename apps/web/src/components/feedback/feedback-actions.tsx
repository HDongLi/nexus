import { Button, ConfirmButton, TextArea } from "@nexus/ui-kit";
import { RefreshCw } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";
import {
  acceptSentence,
  acceptTextProblem,
  REJECT_SENTENCE,
  requiredTextProblem,
  type Feedback,
  type TriageAction,
} from "../../lib/feedback.ts";

export interface FeedbackActionsProps {
  item: Feedback;
  /** 工程名（清单没到是「（工程名取不到）」）：接受的确认态那句要带它。 */
  projectName: string;
  /** 工程已删除（工程清单到了、里面没有它）：接受点不动，一句说明为什么（规格题 7）。 */
  projectGone: boolean;
  /** 正在处理的动作；不是这一条在处理时是 undefined。在途时四个按钮都锁住，点的那个字换成「正在处理……」。 */
  pending: TriageAction | undefined;
  /** 成功回 true（备注的框据此清空）；失败回 false，文字留在框里让人改。 */
  onAction: (item: Feedback, action: TriageAction, text: string) => Promise<boolean>;
  /** 两步确认进入确认态：那一句后果由页面常显在这一条底下（规格 FB-41）。 */
  onArm: (id: string, sentence: string) => void;
  /** 确认态到点复原：那一句收掉。 */
  onReset: (id: string) => void;
}

const BUSY = "正在处理……";

/** 一个动作的框：多行输入加右下的按钮。两步确认的钮走 ConfirmButton，一下的走提交。 */
function ActionForm({
  label,
  hint,
  value,
  error,
  onChange,
  onSubmit,
  children,
}: {
  label: string;
  hint: string;
  value: string;
  error: string | undefined;
  onChange: (value: string) => void;
  onSubmit: () => void;
  children: (submit: () => void) => ReactNode;
}) {
  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    onSubmit();
  };
  return (
    <form
      onSubmit={submit}
      noValidate
      className="space-y-2 rounded-control border border-border p-3"
    >
      <TextArea
        label={label}
        rows={3}
        value={value}
        hint={hint}
        error={error}
        onChange={(event) => onChange(event.target.value)}
      />
      <div className="flex items-center justify-end gap-2">{children(onSubmit)}</div>
    </form>
  );
}

/**
 * 四个动作（设计 11「四个动作的交互」，规格 FB-18 到 FB-21、FB-41）。待分拣的四个都有；追问中、完结、已驳回的
 * 只有内部备注。接受预填意见的正文可改写、留空用原文；驳回必须写理由——这两个点两下（ConfirmButton，8 秒内没点第二下自己复原）；
 * 追问、备注点一下。页面按码点数先挡超长（服务器仍把关）。文字留在框里：动作失败不丢，换一个动作再回来也还在。
 * 宽屏两列、窄屏一列占满（768 像素以下也能用）。全程不用浏览器原生的对话框。
 */
export function FeedbackActions({
  item,
  projectName,
  projectGone,
  pending,
  onAction,
  onArm,
  onReset,
}: FeedbackActionsProps) {
  // 预填只在挂载那一刻取一次正文：之后轮询重画、别人改了它，都不覆盖分拣人正在改的说明。
  const [texts, setTexts] = useState<Record<TriageAction, string>>(() => ({
    accept: item.text,
    reject: "",
    question: "",
    note: "",
  }));
  const edit =
    (action: TriageAction) =>
    (value: string): void =>
      setTexts((current) => ({ ...current, [action]: value }));
  const locked = pending !== undefined;
  const triage = item.status === "pending";

  const acceptProblem = acceptTextProblem(texts.accept);
  const rejectProblem = requiredTextProblem(texts.reject);
  const questionProblem = requiredTextProblem(texts.question);
  const noteProblem = requiredTextProblem(texts.note);
  /** 空着只锁按钮、不标红（一打开就一片红太吵）；超长才挨着框说。 */
  const tooLong = (problem: string | null, text: string): string | undefined =>
    problem !== null && text.trim() !== "" ? problem : undefined;

  const send = async (action: TriageAction): Promise<void> => {
    const ok = await onAction(item, action, texts[action]);
    if (ok) setTexts((current) => ({ ...current, [action]: "" }));
  };
  const confirmSentence = triage ? acceptSentence(projectName) : "";

  return (
    <div className="space-y-2">
      <p className="flex flex-wrap items-center gap-2 text-caption text-ink-3">
        <span>{triage ? "分拣" : "记一笔"}</span>
        {locked ? (
          <span className="inline-flex items-center gap-1">
            <RefreshCw aria-hidden="true" className="size-3.5 animate-spin" />
            {BUSY}
          </span>
        ) : null}
      </p>
      <div className={`grid gap-3 ${triage ? "md:grid-cols-2" : ""}`}>
        {triage ? (
          <ActionForm
            label="任务说明"
            hint="预填了意见的正文，可以改写；留空就用原文。进了队列，这段话原样交给代理。"
            value={texts.accept}
            error={tooLong(acceptProblem, texts.accept)}
            onChange={edit("accept")}
            onSubmit={() => void send("accept")}
          >
            {(submit) => (
              <ConfirmButton
                variant="secondary"
                size="sm"
                confirmLabel="再点一次接受"
                confirmTitle={confirmSentence}
                disabled={locked || acceptProblem !== null || projectGone}
                onConfirm={submit}
                onArm={() => onArm(item.id, confirmSentence)}
                onReset={() => onReset(item.id)}
              >
                {pending === "accept" ? BUSY : "接受进队列"}
              </ConfirmButton>
            )}
          </ActionForm>
        ) : null}
        {triage ? (
          <ActionForm
            label="驳回理由"
            hint="提交人看得到，不能收回。必填。"
            value={texts.reject}
            error={tooLong(rejectProblem, texts.reject)}
            onChange={edit("reject")}
            onSubmit={() => void send("reject")}
          >
            {(submit) => (
              <ConfirmButton
                variant="secondary"
                size="sm"
                confirmLabel="再点一次驳回"
                confirmTitle={REJECT_SENTENCE}
                disabled={locked || rejectProblem !== null}
                onConfirm={submit}
                onArm={() => onArm(item.id, REJECT_SENTENCE)}
                onReset={() => onReset(item.id)}
              >
                {pending === "reject" ? BUSY : "驳回"}
              </ConfirmButton>
            )}
          </ActionForm>
        ) : null}
        {triage ? (
          <ActionForm
            label="要提交人补充的问题"
            hint="提交人看得到。必填。"
            value={texts.question}
            error={tooLong(questionProblem, texts.question)}
            onChange={edit("question")}
            onSubmit={() => void send("question")}
          >
            {() => (
              <Button
                type="submit"
                variant="secondary"
                size="sm"
                disabled={locked || questionProblem !== null}
                aria-busy={pending === "question"}
              >
                {pending === "question" ? BUSY : "追问"}
              </Button>
            )}
          </ActionForm>
        ) : null}
        <ActionForm
          label="内部备注"
          hint="只有分拣面看得到，提交人看不到。不改状态。必填。"
          value={texts.note}
          error={tooLong(noteProblem, texts.note)}
          onChange={edit("note")}
          onSubmit={() => void send("note")}
        >
          {() => (
            <Button
              type="submit"
              variant="secondary"
              size="sm"
              disabled={locked || noteProblem !== null}
              aria-busy={pending === "note"}
            >
              {pending === "note" ? BUSY : "记备注"}
            </Button>
          )}
        </ActionForm>
      </div>
    </div>
  );
}
