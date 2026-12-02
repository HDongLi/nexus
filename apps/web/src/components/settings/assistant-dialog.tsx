import { Button, Dialog, Notice, type DialogProps } from "@nexus/ui-kit";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, callApi, type Outcome } from "../../lib/api.ts";
import type { AssistantConfig } from "../../lib/assistants.ts";
import {
  assistantFormError,
  assistantFormOf,
  blankAssistantForm,
  createBody,
  saveFailureView,
  switchAdapter,
  updateBody,
  type AssistantFormErrors,
  type AssistantFormField,
  type AssistantFormState,
  type SaveFailureView,
} from "../../lib/assistant-form.ts";
import { explainFailure } from "../../lib/failure.ts";
import { withoutErrorIfFilled } from "../../lib/field-errors.ts";
import { useDelayedFlag } from "../../lib/use-delayed-flag.ts";
import {
  AssistantCommandFields,
  AssistantEnvFields,
  AssistantKindFields,
  useAssistantFormInputs,
} from "./assistant-form-fields.tsx";

/** 两个模式各带各的属性：登记没有对象，编辑带着这一条现在的样子。`?: never` 让登记时传了也编译不过。 */
type Mode = { mode: "create"; assistant?: never } | { mode: "edit"; assistant: AssistantConfig };

// 类型别名而不是接口：接口不能扩展联合类型（Mode 两个模式各带各的属性）。
export type AssistantDialogProps = Omit<DialogProps, "title" | "footer" | "children"> &
  Mode & {
    /** 存成了：把接口回的那条交给页面换清单，对话框由页面关掉。 */
    onSaved: (assistant: AssistantConfig) => void;
    onSessionExpired: () => void;
  };

/**
 * 登记和编辑助手（设计 04b「页面」，2026-12-02 T-0069）：一个对话框两个模式。
 * 名字、种类、可执行文件与固定参数（或模型与用力程度）、环境变量两块；规则和请求体在 lib/assistant-form.ts。
 * 登记时 POST（编号平台铸，表单里没有这一栏）；编辑时 PATCH，只带变了的键，一样都没变就不发请求、直接关。
 * 失败之后显示什么、放在哪一块由 saveFailureView 定：属于环境变量两块的 400 显示在那一块里
 * （固定值里像密钥的值被拒就是这条路），其余在对话框底部；编辑时助手已经被别人删了就说清、只留取消。
 * 请求在途时关闭的入口一概不理（Esc、叉、遮罩，Dialog 把四种关法并成一个回调）：结果不该被错过。
 * 全程不用浏览器原生对话框。
 */
export function AssistantDialog({
  mode,
  assistant,
  onSaved,
  onSessionExpired,
  ...dialog
}: AssistantDialogProps) {
  const [state, setState] = useState<AssistantFormState>(() =>
    mode === "edit" && assistant !== undefined ? assistantFormOf(assistant) : blankAssistantForm(),
  );
  const [errors, setErrors] = useState<AssistantFormErrors>({});
  const [failure, setFailure] = useState<SaveFailureView | null>(null);
  // 这一条已经不在了：只留取消。「保存」不画，回车提交也在这里拦下——再发只是又一次 404。
  const gone = failure !== null && !failure.canSave;
  const [pending, setPending] = useState(false);
  const busy = useDelayedFlag(pending);
  // 提交在途的标记：按钮已经点了不能点，这里当场拒绝第二次，不等界面重画。
  const inFlight = useRef(false);
  const inputs = useAssistantFormInputs();
  // 环境变量那一块的失败：那份表单比视口高、人多半停在底下点「登记」，失败一出现就把它滚进视野
  // （同服务器对话框的教训：不滚的话常显等于没显）。底部那条不用管：人就停在按钮旁边。
  const envFailureRef = useRef<HTMLDivElement>(null);
  const showEnvFailure = failure !== null && failure.where === "env";
  useEffect(() => {
    if (showEnvFailure) envFailureRef.current?.scrollIntoView({ block: "nearest" });
  }, [showEnvFailure]);

  const edit = (patch: Partial<AssistantFormState>): void => {
    setState((current) =>
      patch.adapter !== undefined && patch.adapter !== current.adapter
        ? switchAdapter(current, patch.adapter)
        : { ...current, ...patch },
    );
    // 重新有内容的框，撤掉它上一次那句「请输入」（那是上一次提交时的事）。
    setErrors((current) => {
      let next = current;
      for (const [key, value] of Object.entries(patch)) {
        if (typeof value === "string")
          next = withoutErrorIfFilled(next, key as AssistantFormField, value);
      }
      return next;
    });
  };

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (inFlight.current || gone) return;
    const invalid = assistantFormError(state);
    if (invalid !== null) {
      // 这次填对了，别的字段下面上一次留下的那句话不再成立。
      setErrors({ [invalid.field]: invalid.message });
      setFailure(null);
      inputs[invalid.field].current?.focus();
      return;
    }
    // 编辑：只带变了的键，一样都没变就不发请求、关掉就是。
    const body =
      mode === "edit" && assistant !== undefined ? updateBody(assistant, state) : undefined;
    if (mode === "edit" && (assistant === undefined || body === undefined)) {
      dialog.onClose();
      return;
    }
    inFlight.current = true;
    setPending(true);
    setErrors({});
    setFailure(null);
    // 登记时 POST（编号省了平台铸）；编辑时 PATCH。
    let result: Outcome<{ assistant: AssistantConfig }>;
    if (mode === "create") {
      result = await callApi(() => api.POST("/api/v1/assistants", { body: createBody(state) }));
    } else if (assistant !== undefined && body !== undefined) {
      result = await callApi(() =>
        api.PATCH("/api/v1/assistants/{assistantId}", {
          params: { path: { assistantId: assistant.id } },
          body,
        }),
      );
    } else {
      // 进不了这一步：编辑而没有对象、或者一样都没变，上面已经关掉了。真到了也不乱发。
      inFlight.current = false;
      setPending(false);
      return;
    }
    inFlight.current = false;
    setPending(false);
    if (result.ok) {
      onSaved(result.data.assistant);
      return;
    }
    if (result.failure.code === "auth_required") {
      onSessionExpired();
      return;
    }
    // 对话框不关，原因常显；放在哪一块、还能不能再保存由纯函数定。
    setFailure(
      saveFailureView({
        mode,
        failure: result.failure,
        details: result.details,
        text: explainFailure(result.failure, result.details),
      }),
    );
  };

  // 请求在途时关闭的入口一概不理（T-0079 删除工程对话框的做法）。
  const close = (): void => {
    if (inFlight.current) return;
    dialog.onClose();
  };

  const action = mode === "edit" ? "保存" : "登记";
  return (
    <Dialog
      {...dialog}
      onClose={close}
      title={mode === "edit" ? "编辑助手" : "登记助手"}
      description="改了只影响之后启动的会话。登记之后在清单里点「试一下」，看它通不通。"
      footer={
        <>
          <Button variant="secondary" onClick={close} disabled={pending}>
            取消
          </Button>
          {gone ? null : (
            <Button type="submit" form="assistant-form" disabled={pending} aria-busy={pending}>
              {busy ? `正在${action}…` : action}
            </Button>
          )}
        </>
      }
    >
      <form
        id="assistant-form"
        className="space-y-4"
        noValidate
        onSubmit={(event) => void submit(event)}
      >
        {/* 编辑时编号只读显示（建好后不能改）；登记时表单里没有这一栏，编号由平台铸（设计 04b「页面」）。 */}
        {mode === "edit" && assistant !== undefined ? (
          <p className="text-caption text-ink-3">
            编号 <span className="font-mono text-ink-2">{assistant.id}</span>（建好后不能改）
          </p>
        ) : null}
        <AssistantKindFields state={state} errors={errors} onEdit={edit} inputs={inputs} />
        <AssistantCommandFields state={state} errors={errors} onEdit={edit} inputs={inputs} />
        <AssistantEnvFields
          state={state}
          errors={errors}
          onEdit={edit}
          inputs={inputs}
          failure={
            failure !== null && failure.where === "env" ? (
              <div ref={envFailureRef}>
                <Notice tone="error" title={failure.title} requestId={failure.requestId}>
                  {failure.detail}
                </Notice>
              </div>
            ) : null
          }
        />
        {/* 底部的结果条：请求失败常显在这里，挨着「登记 / 保存」那个按钮（设计 04b「页面」）。 */}
        {failure !== null && failure.where === "form" ? (
          <Notice tone="error" title={failure.title} requestId={failure.requestId}>
            {failure.detail}
          </Notice>
        ) : null}
      </form>
    </Dialog>
  );
}
