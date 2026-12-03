import { Button, Dialog, Notice } from "@nexus/ui-kit";
import { useRef, useState } from "react";
import type { Explanation } from "../../lib/failure.ts";
import { DOC_ROOT_LABEL, nameOf, parentOf, type DocEntry } from "../../lib/project-docs.ts";
import type { ProjectDocsModel } from "../../lib/use-project-docs.ts";
import { FolderTree } from "./folder-tree.tsx";

/**
 * 「移到…」「复制到…」的对话框（设计 10「改名、移动、新建」「复制」，规格 PD-30、PD-31、PD-49，2026-12-03 T-0092）：
 * 一棵可选的文件夹树（含文档根），选中一个，确认点一下。复制和移动共用，只换标题和那一下调的接口。
 * 关闭钮在对话框里面、点得到，Esc 也能关（ui-kit 的 Dialog 自带）；请求在途时关闭的入口一概不理。失败在对话框里常显。
 */
export interface TargetRequest {
  entry: DocEntry;
  mode: "move" | "copy";
}

export function TargetDialog({
  docs,
  request,
  onClose,
}: {
  docs: ProjectDocsModel;
  request: TargetRequest;
  onClose: () => void;
}) {
  const { entry, mode } = request;
  const [selected, setSelected] = useState("");
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<Explanation | null>(null);
  const inFlight = useRef(false);
  const verb = mode === "move" ? "移动" : "复制";
  // 目标就是它现在所在的文件夹：服务器什么都不动（设计 10「撞名的两类处置」），按钮点不动省一次来回。
  const pointless = selected === parentOf(entry.path);

  // 不叫 confirm：那是浏览器原生弹窗的名字（本仓禁用），审查搜 confirm( 时别撞上这里。
  const submit = async (): Promise<void> => {
    if (inFlight.current || pointless) return;
    inFlight.current = true;
    setPending(true);
    const result =
      mode === "move"
        ? await docs.move(entry.path, selected, entry.kind)
        : await docs.copy(entry.path, selected);
    inFlight.current = false;
    setPending(false);
    if (result.ok) onClose();
    else setFailure(result.failure);
  };
  const close = (): void => {
    if (!inFlight.current) onClose();
  };

  return (
    <Dialog
      title={`${verb}到…`}
      description={`${verb}「${entry.name}」：选一个目标文件夹。`}
      onClose={close}
      footer={
        <>
          <Button variant="secondary" onClick={close} disabled={pending}>
            关闭
          </Button>
          <Button onClick={() => void submit()} disabled={pending || pointless} aria-busy={pending}>
            {pending
              ? `正在${verb}…`
              : `${verb}到${selected === "" ? DOC_ROOT_LABEL : nameOf(selected)}`}
          </Button>
        </>
      }
    >
      <div className="max-h-72 overflow-y-auto rounded-control border border-border p-2">
        <FolderTree
          projectId={docs.projectId}
          currentPath={selected}
          onOpen={setSelected}
          onMoveTo={() => undefined}
          onFiles={() => undefined}
        />
      </div>
      {pointless ? <p className="mt-2 text-ink-2">它现在就在这个文件夹里。</p> : null}
      {failure !== null ? (
        <Notice tone="error" title={failure.title} requestId={failure.requestId} className="mt-3">
          {failure.detail}
        </Notice>
      ) : null}
    </Dialog>
  );
}
