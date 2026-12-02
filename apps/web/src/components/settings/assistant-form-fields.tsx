import { SelectInput, Switch, TextArea, TextInput } from "@nexus/ui-kit";
import { useRef, type ReactNode, type RefObject } from "react";
import type { AssistantFormErrors, AssistantFormState } from "../../lib/assistant-form.ts";

/**
 * 登记和编辑助手的输入框（设计 04b「页面」，2026-12-02 T-0069）。从对话框里拆出来是为了那个文件的 400 行上限：
 * 对话框只留保存的逻辑，这里只有输入框和它们的写法。
 * 输入框一律各占一整行、上下叠着放（设计 04b「页面」的窄窗口一条）：宽屏窄屏同一个样子，对话框自己内部滚动。
 */

export interface AssistantFormInputs {
  name: RefObject<HTMLInputElement | null>;
  executable: RefObject<HTMLInputElement | null>;
  args: RefObject<HTMLTextAreaElement | null>;
  model: RefObject<HTMLInputElement | null>;
  effort: RefObject<HTMLInputElement | null>;
  envNames: RefObject<HTMLTextAreaElement | null>;
  env: RefObject<HTMLTextAreaElement | null>;
}

/** 七个会出错的输入框的引用：校验没过时把焦点送到出错的那个框。 */
export function useAssistantFormInputs(): AssistantFormInputs {
  return {
    name: useRef<HTMLInputElement>(null),
    executable: useRef<HTMLInputElement>(null),
    args: useRef<HTMLTextAreaElement>(null),
    model: useRef<HTMLInputElement>(null),
    effort: useRef<HTMLInputElement>(null),
    envNames: useRef<HTMLTextAreaElement>(null),
    env: useRef<HTMLTextAreaElement>(null),
  };
}

interface FieldProps {
  state: AssistantFormState;
  errors: AssistantFormErrors;
  /** 改了哪个框就带哪个键（种类换了由对话框按 switchAdapter 处理可执行文件）。 */
  onEdit: (patch: Partial<AssistantFormState>) => void;
  inputs: AssistantFormInputs;
}

/** 名字和种类。种类换了，下面的命令、模型几块跟着变（设计 04b「页面」）。 */
export function AssistantKindFields({ state, errors, onEdit, inputs }: FieldProps) {
  return (
    <>
      <TextInput
        ref={inputs.name}
        data-autofocus
        label="名字"
        name="name"
        hint="给人在清单里看的名字。"
        autoComplete="off"
        spellCheck={false}
        value={state.name}
        onChange={(event) => onEdit({ name: event.target.value })}
        error={errors.name}
      />
      <SelectInput
        label="种类"
        name="adapter"
        value={state.adapter}
        onChange={(event) =>
          onEdit({ adapter: event.target.value === "claude-code" ? "claude-code" : "ndjson" })
        }
      >
        <option value="claude-code">Claude Code</option>
        <option value="ndjson">通用线协议</option>
      </SelectInput>
    </>
  );
}

/**
 * 命令：可执行文件；通用线协议另有固定参数（一行一个）和「支持续接」；Claude Code 另有模型和用力程度（可留空）。
 * 只对另一种种类有意义的框不画，但内容留在表单里——切回去还在（lib/assistant-form.ts 的 switchAdapter）。
 */
export function AssistantCommandFields({ state, errors, onEdit, inputs }: FieldProps) {
  const claude = state.adapter === "claude-code";
  // 切到 Claude Code 之后固定参数收起来了：它对这个种类不生效，明说一句，别让人以为存上了。
  const argsHidden = claude && state.args.trim() !== "";
  return (
    <>
      <TextInput
        ref={inputs.executable}
        label="可执行文件"
        name="executable"
        placeholder={claude ? "claude" : "node"}
        hint={
          claude
            ? "服务器 PATH 上的命令，或绝对路径。Claude Code 的参数由平台自己拼，这里只填这一项。"
            : "服务器 PATH 上的命令，或绝对路径。"
        }
        autoComplete="off"
        spellCheck={false}
        value={state.executable}
        onChange={(event) => onEdit({ executable: event.target.value })}
        error={errors.executable}
      />
      {claude ? (
        <>
          <TextInput
            ref={inputs.model}
            label="模型"
            name="model"
            placeholder="留空用它自己的缺省"
            autoComplete="off"
            spellCheck={false}
            value={state.model}
            onChange={(event) => onEdit({ model: event.target.value })}
            error={errors.model}
          />
          <TextInput
            ref={inputs.effort}
            label="用力程度"
            name="effort"
            hint="留空用它自己的缺省。可选：low、medium、high、xhigh、max。"
            autoComplete="off"
            spellCheck={false}
            value={state.effort}
            onChange={(event) => onEdit({ effort: event.target.value })}
            error={errors.effort}
          />
        </>
      ) : (
        <>
          <TextArea
            ref={inputs.args}
            label="固定参数"
            name="args"
            rows={2}
            hint="一行一个参数，接在可执行文件后面。"
            autoComplete="off"
            spellCheck={false}
            value={state.args}
            onChange={(event) => onEdit({ args: event.target.value })}
            error={errors.args}
          />
          <Switch
            label="支持续接"
            hint="关掉之后，停了再启动就是一段新的对话。"
            checked={state.resume}
            onCheckedChange={(resume) => onEdit({ resume })}
          />
        </>
      )}
      {argsHidden ? (
        <p className="text-caption text-ink-3">
          固定参数对 Claude Code 不生效，保存时不带；切回通用线协议它还在。
        </p>
      ) : null}
    </>
  );
}

/** 环境变量那一块（设计 04b 待裁点 1：平台不存任何密钥）。failure：这一块的保存失败，常显在这一块里。 */
export function AssistantEnvFields({
  state,
  errors,
  onEdit,
  inputs,
  failure,
}: FieldProps & { failure?: ReactNode }) {
  const claude = state.adapter === "claude-code";
  return (
    <div className="space-y-4 border-t border-border pt-4">
      <div>
        <h3 className="text-ui font-medium text-foreground">环境变量</h3>
        {/* 常显的一句（设计 04b「页面」）：凭据放哪、这里为什么只填名字。 */}
        <p className="text-caption text-ink-2">
          密钥请放进运行平台那个账号的环境变量，这里只填名字，值不经过平台。
        </p>
      </div>
      {failure}
      <TextArea
        ref={inputs.envNames}
        label="按名字透传"
        name="envNames"
        rows={2}
        hint={
          claude
            ? "一行一个名字。例如 ANTHROPIC_AUTH_TOKEN、ANTHROPIC_BASE_URL。"
            : "一行一个名字。"
        }
        autoComplete="off"
        spellCheck={false}
        value={state.envNames}
        onChange={(event) => onEdit({ envNames: event.target.value })}
        error={errors.envNames}
      />
      <TextArea
        ref={inputs.env}
        label="固定值"
        name="env"
        rows={2}
        hint="一行一个「名字=值」。密钥不放这里：填了像密钥的值，保存会被拒。"
        autoComplete="off"
        spellCheck={false}
        value={state.env}
        onChange={(event) => onEdit({ env: event.target.value })}
        error={errors.env}
      />
    </div>
  );
}
