import { Button, Notice, TextInput } from "@nexus/ui-kit";
import { useId, useRef, useState, type FormEvent } from "react";
import { api, callApi } from "../../lib/api.ts";
import { explainFailure, type Explanation } from "../../lib/failure.ts";
import {
  TOKEN_NAME_RULE,
  normalizeTokenName,
  tokenNameProblem,
  type CreatedToken,
} from "../../lib/git-access.ts";
import { useDelayedFlag } from "../../lib/use-delayed-flag.ts";

export interface CreateTokenFormProps {
  /**
   * 建成了：服务器回的令牌加原文交给页面——令牌换进清单，原文只给「只显示这一次」那张卡。
   * 这里自己不保存任何一样。
   */
  onCreated: (created: CreatedToken) => void;
  /** 登录没了：交还给页面，它会把人送回登录页。 */
  onSessionExpired: () => void;
}

/**
 * 新建访问令牌的表单（设计 07「页面」，规格 GA-26、GA-27、GA-33，2026-12-03 T-0075）：
 * 一个名字输入框加「新建」，放在页面上而不是对话框里——建成后要紧接着显示只出现一次的原文。
 * 页面只拦明显的（空名字），不发请求；其余照服务器 400 的话显示。失败一律常显在表单下面，不用浏览器原生弹窗。
 * 名字的规则那句写在输入框下面，出错时让位给那句错。
 */
export function CreateTokenForm({ onCreated, onSessionExpired }: CreateTokenFormProps) {
  const [name, setName] = useState("");
  const [nameError, setNameError] = useState<string | undefined>(undefined);
  const [failure, setFailure] = useState<Explanation | null>(null);
  const [pending, setPending] = useState(false);
  const busy = useDelayedFlag(pending);
  // 提交在途的标记：按钮已经点了不能再点，回车也一样，这里当场拒绝第二次，不等界面重画。
  const inFlight = useRef(false);
  const noteId = useId();

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (inFlight.current) return;
    setFailure(null);
    const problem = tokenNameProblem(name);
    if (problem !== undefined) {
      setNameError(problem);
      return;
    }
    setNameError(undefined);
    inFlight.current = true;
    setPending(true);
    const result = await callApi(() =>
      api.POST("/api/v1/access-tokens", { body: { name: normalizeTokenName(name) } }),
    );
    inFlight.current = false;
    setPending(false);
    if (result.ok) {
      // 输入框清空，人可以接着建下一个；上一次的失败提示不再成立。
      setName("");
      onCreated(result.data);
      return;
    }
    if (result.failure.code === "auth_required") {
      onSessionExpired();
      return;
    }
    setFailure(explainFailure(result.failure, result.details));
  };

  return (
    <form
      aria-label="新建访问令牌"
      noValidate
      className="space-y-3"
      onSubmit={(event) => void submit(event)}
    >
      <div className="space-y-1.5">
        {/* 按钮和输入框同高（36），底边对齐就齐平。规则和错话自己写在下面一行，不交给输入框：
            输入框自带的补充会画在它下面，那一行一出来按钮就被挤得和输入框错开一行。 */}
        <div className="flex items-end gap-2">
          <TextInput
            label="名字"
            aria-describedby={noteId}
            aria-invalid={nameError !== undefined ? true : undefined}
            autoComplete="off"
            spellCheck={false}
            placeholder="例如：家里的台式机"
            className="min-w-0 flex-1"
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              if (nameError !== undefined) setNameError(undefined);
            }}
          />
          <Button type="submit" disabled={pending} aria-busy={pending}>
            {busy ? "正在新建…" : "新建"}
          </Button>
        </div>
        {nameError !== undefined ? (
          <p id={noteId} role="alert" className="text-destructive">
            {nameError}
          </p>
        ) : (
          <p id={noteId} className="text-ink-2">
            {TOKEN_NAME_RULE}
          </p>
        )}
      </div>
      {failure !== null ? (
        <Notice tone="error" title={failure.title} requestId={failure.requestId}>
          {failure.detail}
        </Notice>
      ) : null}
    </form>
  );
}
