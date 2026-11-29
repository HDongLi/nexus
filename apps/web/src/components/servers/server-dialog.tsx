import type { ApiFailure } from "@nexus/api-client";
import { Button, Dialog, Notice, type DialogProps } from "@nexus/ui-kit";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, callApi } from "../../lib/api.ts";
import { explainFailure, type Explanation, type FailureDetails } from "../../lib/failure.ts";
import { withoutErrorIfFilled } from "../../lib/field-errors.ts";
import {
  blankServerForm,
  createBody,
  saveSteps,
  serverFormError,
  serverFormOf,
  settingsBody,
  updateBody,
  type SaveStep,
  type ServerFormField,
  type ServerFormErrors,
  type ServerFormState,
} from "../../lib/server-form.ts";
import type { Server, ServerSettings } from "../../lib/servers.ts";
import { useDelayedFlag } from "../../lib/use-delayed-flag.ts";
import {
  ServerBasicsFields,
  ServerConnectionFields,
  useServerFormInputs,
} from "./server-form-fields.tsx";

/** 一步存成了：四样（登记或改）回的是服务器那条，设置回的是这台的连接设置。页面和卡据此换缓存。 */
export type SavedStep =
  | { kind: "server"; server: Server }
  | { kind: "settings"; serverId: string; settings: ServerSettings };

/** 两个模式各带各的属性：登记没有对象，编辑带着这一台和它现在的连接设置。`?: never` 让登记时传了也编译不过。 */
type Mode =
  | { mode: "create"; server?: never; settings?: never }
  | { mode: "edit"; server: Server; settings: ServerSettings };

// 类型别名而不是接口：接口不能扩展联合类型（Mode 两个模式各带各的属性）。
export type ServerDialogProps = Omit<DialogProps, "title" | "footer" | "children"> &
  Mode & {
    /** 每存成一步交回一步：登记一成，清单里就要出现那张卡，不等第二步。 */
    onSaved: (saved: SavedStep) => void;
    /** 这一次保存的每一步都成了。 */
    onDone: () => void;
    onSessionExpired: () => void;
  };

interface StepFailure {
  step: SaveStep;
  failure: ApiFailure;
  details: FailureDetails;
}

/**
 * 登记和编辑服务器（设计 06a「页面」，2026-11-30 T-0050）：一个对话框两个模式。
 * 名字、入口地址、头像字、备注；连接档案（用户、主机、端口）和应用根目录也在这个表单里。
 * 保存分几步由 lib/server-form.ts 的 saveSteps 定：登记先 POST，填了档案或应用根目录再 PUT 设置——
 * 两步都是页面发的，后端不替页面拼。第二步失败时对话框不关、常显那句话并说明「服务器已登记，连接设置没存上」，
 * 再点保存只重发设置那一步。编辑时 PATCH（四样里有变才发）加 PUT 设置（总是整体替换）。
 * 409 重名挪到名字那一栏挨着说；别的失败在对话框里常显；全程不用浏览器原生对话框。
 */
export function ServerDialog({
  mode,
  server,
  settings,
  onSaved,
  onDone,
  onSessionExpired,
  ...dialog
}: ServerDialogProps) {
  const [state, setState] = useState<ServerFormState>(() =>
    mode === "edit" && server !== undefined && settings !== undefined
      ? serverFormOf(server, settings)
      : blankServerForm(),
  );
  const [errors, setErrors] = useState<ServerFormErrors>({});
  const [failure, setFailure] = useState<Explanation | null>(null);
  const [pending, setPending] = useState(false);
  const busy = useDelayedFlag(pending);
  // 提交在途的标记：按钮已经点了不能点，这里当场拒绝第二次，不等界面重画。
  const inFlight = useRef(false);
  // 存成之后服务器那条的最新样子：编辑时一开始就是这一台；登记时第一步成了才有。
  // 再点保存和它比（四样里有变才发 PATCH）、按它的编号发设置那一步。
  const saved = useRef<Server | undefined>(mode === "edit" ? server : undefined);
  const inputs = useServerFormInputs();
  // 表单级的失败在对话框顶部，而这份表单比视口高、人多半停在底下点「登记」：失败一出现就把它滚进视野。
  // 2026-11-30 端到端截图实测：不滚的话「服务器已登记，连接设置没存上」那句在视野外，常显等于没显。
  // 字段级的失败不用管：焦点已经送到出错的那个框，浏览器自己会把它滚进来。
  const failureRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (failure !== null) failureRef.current?.scrollIntoView({ block: "nearest" });
  }, [failure]);

  const edit = (field: ServerFormField, value: string): void => {
    setState((current) => ({ ...current, [field]: value }));
    setErrors((current) => withoutErrorIfFilled(current, field, value));
  };

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (inFlight.current) return;
    const invalid = serverFormError(state);
    if (invalid !== null) {
      // 这次填对了，别的字段下面上一次留下的那句话不再成立。
      setErrors({ [invalid.field]: invalid.message });
      setFailure(null);
      inputs[invalid.field].current?.focus();
      return;
    }
    const latest = saved.current;
    // 编辑而还没有这一条：没有对象，什么都不发（进不了这一步：编辑时 saved 一开始就是这一台）。
    const steps =
      mode === "create"
        ? saveSteps({ mode, state, createdId: latest?.id ?? "" })
        : latest === undefined
          ? []
          : saveSteps({ mode, state, server: latest });
    setErrors({});
    inFlight.current = true;
    setPending(true);
    setFailure(null);
    let stopped: StepFailure | null = null;
    for (const step of steps) {
      if (step === "create") {
        const result = await callApi(() =>
          api.POST("/api/v1/servers", { body: createBody(state) }),
        );
        if (!result.ok) {
          stopped = { step, failure: result.failure, details: result.details };
          break;
        }
        saved.current = result.data.server;
        onSaved({ kind: "server", server: result.data.server });
        continue;
      }
      const before = saved.current;
      // 登记没成就轮不到后面两步（saveSteps 保证）；真到了也不乱发。
      if (before === undefined) break;
      const serverId = before.id;
      if (step === "patch") {
        const body = updateBody(before, state);
        if (body === undefined) continue;
        const result = await callApi(() =>
          api.PATCH("/api/v1/servers/{serverId}", { params: { path: { serverId } }, body }),
        );
        if (!result.ok) {
          stopped = { step, failure: result.failure, details: result.details };
          break;
        }
        saved.current = result.data.server;
        onSaved({ kind: "server", server: result.data.server });
        continue;
      }
      const body = settingsBody(state);
      const result = await callApi(() =>
        api.PUT("/api/v1/servers/{serverId}/settings", { params: { path: { serverId } }, body }),
      );
      if (!result.ok) {
        stopped = { step, failure: result.failure, details: result.details };
        break;
      }
      onSaved({ kind: "settings", serverId, settings: result.data.settings });
    }
    inFlight.current = false;
    setPending(false);
    if (stopped === null) {
      onDone();
      return;
    }
    if (stopped.failure.code === "auth_required") {
      onSessionExpired();
      return;
    }
    const text = explainFailure(stopped.failure, stopped.details);
    // 重名是名字那一栏的事：挨着输入框说，焦点回到那里，人改完就能再交（同建号、改组名的做法）。
    if (stopped.step !== "settings" && stopped.failure.code === "servers_name_taken") {
      setErrors({ name: text.title });
      setFailure(null);
      inputs.name.current?.focus();
      return;
    }
    if (stopped.step !== "settings") {
      setFailure(text);
      return;
    }
    // 设置那一步失败：对话框不关。前面的一步要是已经落了库，说清什么存上了、再点保存会发什么。
    // 请求号只在服务器给了的时候带上（exactOptionalPropertyTypes 在册）。
    const partial = (title: string, tail: string): Explanation => ({
      title,
      detail: `${text.title}：${text.detail} ${tail}`,
      ...(text.requestId === undefined ? {} : { requestId: text.requestId }),
    });
    if (mode === "create") {
      setFailure(
        partial("服务器已登记，连接设置没存上", "再点「保存」只会重发连接设置，不会重复登记。"),
      );
      return;
    }
    setFailure(
      steps.includes("patch")
        ? partial("改动已保存，连接设置没存上", "再点「保存」会重发连接设置。")
        : partial("连接设置没存上", "填的内容都还在，改一改再点「保存」。"),
    );
  };

  // 登记那一步成了之后，这个对话框只是在补连接设置：四样锁住（登记不能再发一遍，改了也不会被存），
  // 按钮的字也从「登记」换成「保存」。要改四样，关掉对话框，从卡上点「编辑」。
  const registered = mode === "create" && saved.current !== undefined;
  const action = mode === "edit" || registered ? "保存" : "登记";
  return (
    <Dialog
      {...dialog}
      title={mode === "edit" ? "编辑服务器" : "登记服务器"}
      description={
        mode === "edit"
          ? "按编号改这一台：用户组的认领和它的历史都还指得上。"
          : "登记一台生产服务器。登记不连那台机器；填了连接档案，登记后点「验证连接」试一次。"
      }
      footer={
        <>
          <Button variant="secondary" onClick={dialog.onClose}>
            取消
          </Button>
          <Button type="submit" form="server-form" disabled={pending} aria-busy={pending}>
            {busy ? `正在${action}…` : action}
          </Button>
        </>
      }
    >
      <form
        id="server-form"
        className="space-y-4"
        noValidate
        onSubmit={(event) => void submit(event)}
      >
        {failure ? (
          <div ref={failureRef}>
            <Notice tone="error" title={failure.title} requestId={failure.requestId}>
              {failure.detail}
            </Notice>
          </div>
        ) : null}
        <ServerBasicsFields
          state={state}
          errors={errors}
          onEdit={edit}
          inputs={inputs}
          locked={registered}
        />
        <ServerConnectionFields state={state} errors={errors} onEdit={edit} inputs={inputs} />
      </form>
    </Dialog>
  );
}
