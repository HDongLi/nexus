import { Button, Dialog, Notice, TextInput, type DialogProps } from "@nexus/ui-kit";
import { useRef, useState, type FormEvent } from "react";
import { api, callApi } from "../../lib/api.ts";
import { explainFailure, explainProjectDeleteForbidden } from "../../lib/failure.ts";
import { slugConfirmed, type Project } from "../../lib/projects.ts";

/** 删除请求落定后对话框对页面的回话。 */
export type DeleteProjectOutcome =
  /** 删成了。 */
  | { kind: "deleted" }
  /** 别人或别的窗口已经删了：页面回到现成的「不存在」那张卡。 */
  | { kind: "gone" }
  /** 看得见但删不了：说完就关，工程原样。 */
  | { kind: "forbidden"; title: string; detail: string };

export interface DeleteProjectDialogProps extends Omit<DialogProps, "title" | "footer"> {
  project: Project;
  /** 请求落定之后的回话：删成了、已经不在了、或者权限不够。其余失败都留在对话框里说。 */
  onSettled: (outcome: DeleteProjectOutcome) => void;
  onSessionExpired: () => void;
}

/**
 * 删除工程的两步确认（规格 P-48，设计 08「页面」，2026-12-02 T-0079）。
 * 不用两击确认钮：删的是仓库里全部提交和分支，要人亲手把短名敲对，「删除」才点得动。
 *
 * 九种状态：输入不等于短名「删除」点不动、不发请求；请求在途时关闭的入口一概不理（结果不该被错过）；
 * 取消的任何一种关法都不发过请求、输入随对话框一起没了；409 被挡时对话框不关、原因逐条常显、输入留着、工程原样；
 * 403 说权限不够后关掉；404 是别人已经删了，页面换成「不存在」那张卡；5xx 和网络失败在对话框里常显并带请求号。
 */
export function DeleteProjectDialog({
  project,
  onSettled,
  onSessionExpired,
  ...dialog
}: DeleteProjectDialogProps) {
  const [typed, setTyped] = useState("");
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<ReturnType<typeof explainFailure> | null>(null);
  const inFlight = useRef(false);
  const confirmed = slugConfirmed(project.slug, typed);

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    // 按钮已经点不动，这里再挡一道：回车也能提交表单，不能绕过短名那一关。
    if (inFlight.current || !confirmed) return;
    inFlight.current = true;
    setPending(true);
    const result = await callApi(() =>
      api.DELETE("/api/v1/projects/{projectId}", { params: { path: { projectId: project.id } } }),
    );
    inFlight.current = false;
    setPending(false);
    if (result.ok) {
      onSettled({ kind: "deleted" });
      return;
    }
    const { failure: hit, details } = result;
    if (hit.code === "auth_required") {
      onSessionExpired();
      return;
    }
    // 别人或别的窗口已经删了：和编号不存在回得一样（规格 P-39「再删一次回 404」），页面交给「不存在」那张卡。
    if (hit.code === "not_found") {
      onSettled({ kind: "gone" });
      return;
    }
    // 看得见但删不了：说「删除」而不是「改」，说完关掉，工程原样。
    if (hit.code === "projects_forbidden") {
      const said = explainProjectDeleteForbidden(hit);
      onSettled({ kind: "forbidden", title: said.title, detail: said.detail });
      return;
    }
    // 409 被挡、5xx、网络：对话框不关，失败常显；输入留着，处理完回来不用再敲一遍。
    setFailure(explainFailure(hit, details));
  };

  // 请求在途时关闭的入口一概不理：Esc、叉、遮罩都走到这里（Dialog 把四种关法并成一个回调）。
  const close = (): void => {
    if (inFlight.current) return;
    dialog.onClose();
  };

  return (
    <Dialog
      {...dialog}
      onClose={close}
      title="删除工程"
      description="删了不能恢复。要删，请在下面输入这个工程的短名。"
      footer={
        <>
          <Button variant="secondary" onClick={close} disabled={pending}>
            取消
          </Button>
          <Button
            type="submit"
            form="delete-project"
            variant="destructive"
            disabled={pending || !confirmed}
            aria-busy={pending}
          >
            {pending ? "正在删…" : "删除"}
          </Button>
        </>
      }
    >
      <form
        id="delete-project"
        className="space-y-4"
        noValidate
        onSubmit={(event) => void submit(event)}
      >
        {failure ? (
          <Notice tone="error" title={failure.title} requestId={failure.requestId}>
            {/* 逐条列原因和去哪儿处理（规格 P-41）：被挡的时候把每一行单独说出来，不揉成一句。 */}
            {failure.lines && failure.lines.length > 0 ? (
              <ul className="list-disc space-y-1 pl-4">
                {failure.lines.map((line) => (
                  <li key={line.what}>
                    {line.what}。去哪儿处理：{line.where}
                  </li>
                ))}
              </ul>
            ) : null}
            <p>{failure.detail}</p>
          </Notice>
        ) : null}
        <div className="space-y-1.5">
          <p className="text-ink-2">
            删掉的是工程记录、仓库（全部提交和分支）、谁能看见它的关系，和它停用的发布绑定。
            会话的对话记录、发布历史平台还留着。短名{" "}
            <span className="font-mono">{project.slug}</span> 会被释放，别的工程可以用它。
          </p>
        </div>
        <TextInput
          data-autofocus
          label="短名"
          name="slug"
          autoComplete="off"
          spellCheck={false}
          placeholder={project.slug}
          hint="输入和短名逐字相等，「删除」才点得动。"
          value={typed}
          onChange={(event) => setTyped(event.target.value)}
        />
      </form>
    </Dialog>
  );
}
