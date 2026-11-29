import { Button, Dialog, Notice, TextInput, type DialogProps } from "@nexus/ui-kit";
import { useRef, useState, type FormEvent } from "react";
import { api, callApi } from "../../lib/api.ts";
import { withoutErrorIfFilled, type FieldErrors } from "../../lib/field-errors.ts";
import { explainFailure, type Explanation } from "../../lib/failure.ts";
import type { Session } from "../../lib/sessions.ts";
import { useDelayedFlag } from "../../lib/use-delayed-flag.ts";

type Field = "name";

/** 聊天位名字与沙盒任务名共用同一套规则（A-11：一个名字空间，后端 schemas.ts 的同一个式子）。 */
const NAME_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;
const NAME_HINT = "1 到 40 个字母、数字、短横线或下划线；留空就是「聊天位」。";

export interface CreateChatDialogProps extends Omit<DialogProps, "title" | "footer"> {
  projectId: string;
  /** 建成了（201 新建或 200 回已有的）：页面把会话补进清单并选中它。 */
  onCreated: (session: Session) => void;
  onSessionExpired: () => void;
}

/** 新建聊天位：另开一段有名字的会话，能力同主会话。重名与配额的 409 常显在对话框里（G-41）。 */
export function CreateChatDialog({
  projectId,
  onCreated,
  onSessionExpired,
  ...dialog
}: CreateChatDialogProps) {
  const [name, setName] = useState("");
  const [errors, setErrors] = useState<FieldErrors<Field>>({});
  const [failure, setFailure] = useState<Explanation | null>(null);
  const [pending, setPending] = useState(false);
  const busy = useDelayedFlag(pending);
  const inFlight = useRef(false);
  const nameRef = useRef<HTMLInputElement>(null);

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (inFlight.current) return;
    if (name !== "" && !NAME_PATTERN.test(name)) {
      setErrors({ name: NAME_HINT });
      setFailure(null);
      return;
    }
    setErrors({});
    inFlight.current = true;
    setPending(true);
    const result = await callApi(() =>
      api.POST("/api/v1/projects/{projectId}/sessions", {
        params: { path: { projectId } },
        body: { kind: "chat", ...(name === "" ? {} : { name }) },
      }),
    );
    inFlight.current = false;
    setPending(false);
    if (!result.ok) {
      if (result.failure.code === "auth_required") {
        onSessionExpired();
        return;
      }
      const text = explainFailure(result.failure, result.details);
      if (result.failure.code === "sessions_name_taken") {
        setErrors({ name: text.title });
        nameRef.current?.focus();
        return;
      }
      setFailure(text);
      return;
    }
    onCreated(result.data.session);
  };

  return (
    <Dialog
      {...dialog}
      title="新建聊天位"
      description="另开一段会话，能力同主会话。"
      footer={
        <>
          <Button variant="secondary" onClick={dialog.onClose}>
            取消
          </Button>
          <Button type="submit" form="create-chat" disabled={pending} aria-busy={pending}>
            {busy ? "正在创建…" : "创建"}
          </Button>
        </>
      }
    >
      <form
        id="create-chat"
        className="space-y-4"
        noValidate
        onSubmit={(event) => void submit(event)}
      >
        {failure ? (
          <Notice tone="error" title={failure.title} requestId={failure.requestId}>
            {failure.detail}
          </Notice>
        ) : null}
        <TextInput
          ref={nameRef}
          data-autofocus
          label="名字"
          name="name"
          hint={NAME_HINT}
          autoCapitalize="none"
          autoComplete="off"
          spellCheck={false}
          value={name}
          onChange={(event) => {
            setName(event.target.value);
            setErrors((current) => withoutErrorIfFilled(current, "name", event.target.value));
          }}
          error={errors.name}
        />
      </form>
    </Dialog>
  );
}
