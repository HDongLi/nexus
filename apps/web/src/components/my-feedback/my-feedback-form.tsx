import { Button, Notice, Panel, SelectInput, TextArea } from "@nexus/ui-kit";
import { MessageSquarePlus } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import {
  FEEDBACK_TEXT_MAX_CODEPOINTS,
  FEEDBACK_TYPES,
  TYPE_LABELS,
  codepointLength,
  requiredTextProblem,
  submitProjectProblem,
  type FeedbackType,
} from "../../lib/my-feedback.ts";
import { displayNameOf } from "../../lib/projects.ts";
import type { MyFeedbackPageModel } from "../../lib/use-my-feedback.ts";

/**
 * 提交新意见表单面板（2026-12-06，规格 FB-09、FB-10）：
 * 严格对应 POST /api/v1/feedback 的三个字段（projectId、type、text），只列当前用户可见的工程；
 * 行内校验码点数与必选项，提交失败（含 400、404、429 限频、500）以 Notice 常显并保留用户输入。
 */
export function MyFeedbackForm({
  model,
  initialProjectId,
}: {
  model: MyFeedbackPageModel;
  /** 从应用大厅「提意见」带入的预选工程编号（AP-13 / R191，2026-12-07 W2-P2-FE）。 */
  initialProjectId?: string;
}) {
  const [projectId, setProjectId] = useState("");
  const [appliedInitial, setAppliedInitial] = useState<string | undefined>(undefined);
  const [type, setType] = useState<FeedbackType>("bug");
  const [text, setText] = useState("");
  const [attempted, setAttempted] = useState(false);

  const projects = model.projects;

  // 仅在可见工程清单到达且命中合法工程时预选一次，不覆盖用户后续手动切换的选择。
  useEffect(() => {
    if (initialProjectId === undefined || initialProjectId === "") {
      if (appliedInitial !== undefined) setAppliedInitial(undefined);
      return;
    }
    if (
      appliedInitial !== initialProjectId &&
      projects?.some((project) => project.id === initialProjectId) === true
    ) {
      setProjectId(initialProjectId);
      setAppliedInitial(initialProjectId);
    }
  }, [appliedInitial, initialProjectId, projects]);
  const noVisibleProjects = projects !== undefined && projects.length === 0;
  const projectProblem = submitProjectProblem(projectId);
  const textProblem = requiredTextProblem(text);
  const count = codepointLength(text);

  // 未点提交前空值不标红（避免刚打开就一片红）；超过 2000 字立刻提示。
  const projectError = attempted && projectProblem !== null ? projectProblem : undefined;
  const textError =
    textProblem !== null && (attempted || text.trim() !== "") ? textProblem : undefined;

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    setAttempted(true);
    if (projectProblem !== null || textProblem !== null || noVisibleProjects) return;
    const ok = await model.submitFeedback({ projectId, type, text });
    if (ok) {
      setText("");
      setAttempted(false);
    }
  };

  return (
    <Panel title="提交意见" icon={<MessageSquarePlus />} aria-label="提交意见">
      <div className="space-y-4">
        {model.projectsFailure !== null ? (
          <Notice tone="error" title="工程清单拉取失败" requestId={model.projectsFailure.requestId}>
            {model.projectsFailure.detail}
          </Notice>
        ) : null}

        {noVisibleProjects ? (
          <Notice tone="info" title="暂时没有可提交的工程">
            你当前还没有可见的工程。新建工程或请管理员将你加入对应用户组后即可提交意见。
          </Notice>
        ) : null}

        <form onSubmit={(event) => void handleSubmit(event)} noValidate className="space-y-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <SelectInput
              label="工程"
              value={projectId}
              disabled={model.submitting || model.projectsPending || noVisibleProjects}
              error={projectError}
              onChange={(event) => setProjectId(event.target.value)}
            >
              <option value="">{model.projectsPending ? "正在取工程……" : "请选择工程"}</option>
              {projects?.map((project) => (
                <option key={project.id} value={project.id}>
                  {displayNameOf(project)}
                </option>
              ))}
            </SelectInput>

            <SelectInput
              label="类型"
              value={type}
              disabled={model.submitting || noVisibleProjects}
              onChange={(event) => setType(event.target.value as FeedbackType)}
            >
              {FEEDBACK_TYPES.map((item) => (
                <option key={item} value={item}>
                  {TYPE_LABELS[item]}
                </option>
              ))}
            </SelectInput>
          </div>

          <TextArea
            label="意见内容"
            rows={4}
            value={text}
            disabled={model.submitting || noVisibleProjects}
            placeholder="描述遇到的问题、改进想法或想咨询的事……"
            hint={`已写 ${String(count)} / ${String(FEEDBACK_TEXT_MAX_CODEPOINTS)} 字；提交与追加留言共用 60 秒限频。`}
            error={textError}
            onChange={(event) => setText(event.target.value)}
          />

          {model.submitFailure !== null ? (
            <Notice
              tone="error"
              title={model.submitFailure.title}
              requestId={model.submitFailure.requestId}
            >
              {model.submitFailure.detail}
            </Notice>
          ) : null}

          {model.submitSucceeded ? (
            <Notice tone="success" title="意见已提交">
              已进入待分拣，可在下方清单查看处理进展并补充留言。
            </Notice>
          ) : null}

          <div className="flex items-center justify-end">
            <Button
              type="submit"
              variant="default"
              disabled={
                model.submitting || noVisibleProjects || count > FEEDBACK_TEXT_MAX_CODEPOINTS
              }
              aria-busy={model.submitting}
            >
              {model.submitting ? "正在提交……" : "提交意见"}
            </Button>
          </div>
        </form>
      </div>
    </Panel>
  );
}
