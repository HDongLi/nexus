import { SelectInput, Switch, TextArea, TextInput } from "@nexus/ui-kit";
import { useRef, type ReactNode, type RefObject } from "react";
import type { AssistantAdapter } from "../../lib/assistants.ts";
import type { AssistantFormErrors, AssistantFormState } from "../../lib/assistant-form.ts";

/**
 * 登记和编辑助手的输入框（设计 04b 2026-12-02 T-0069；2026-12-10 T-0114 扩 OpenHands 免命令与技能白名单）。
 * 输入框一律各占一整行、上下叠着放，宽屏窄屏同一个样子。
 */

export interface AssistantFormInputs {
  name: RefObject<HTMLInputElement | null>;
  executable: RefObject<HTMLInputElement | null>;
  args: RefObject<HTMLTextAreaElement | null>;
  model: RefObject<HTMLInputElement | null>;
  effort: RefObject<HTMLInputElement | null>;
  envNames: RefObject<HTMLTextAreaElement | null>;
  env: RefObject<HTMLTextAreaElement | null>;
  skills: RefObject<HTMLTextAreaElement | null>;
}

export function useAssistantFormInputs(): AssistantFormInputs {
  return {
    name: useRef<HTMLInputElement>(null),
    executable: useRef<HTMLInputElement>(null),
    args: useRef<HTMLTextAreaElement>(null),
    model: useRef<HTMLInputElement>(null),
    effort: useRef<HTMLInputElement>(null),
    envNames: useRef<HTMLTextAreaElement>(null),
    env: useRef<HTMLTextAreaElement>(null),
    skills: useRef<HTMLTextAreaElement>(null),
  };
}

interface FieldProps {
  state: AssistantFormState;
  errors: AssistantFormErrors;
  onEdit: (patch: Partial<AssistantFormState>) => void;
  inputs: AssistantFormInputs;
}

function parseAdapterValue(raw: string): AssistantAdapter {
  if (raw === "claude-code") return "claude-code";
  if (raw === "openhands") return "openhands";
  return "ndjson";
}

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
        onChange={(event) => onEdit({ adapter: parseAdapterValue(event.target.value) })}
      >
        <option value="claude-code">Claude Code</option>
        <option value="openhands">OpenHands</option>
        <option value="ndjson">通用线协议</option>
      </SelectInput>
    </>
  );
}

export function AssistantCommandFields({ state, errors, onEdit, inputs }: FieldProps) {
  const claude = state.adapter === "claude-code";
  const openhands = state.adapter === "openhands";
  const argsHidden = (claude || openhands) && state.args.trim() !== "";

  return (
    <>
      {openhands ? (
        <p className="rounded-control bg-fill px-3 py-2 text-caption text-ink-2">
          OpenHands 连接平台本机回环常驻服务，无需填写启动命令，默认支持上下文续接。
        </p>
      ) : (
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
      )}

      {claude || openhands ? (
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
          {openhands ? (
            <TextArea
              ref={inputs.skills}
              label="技能白名单"
              name="skills"
              rows={2}
              hint="可省，一行一个技能短名；留空自动挂载仓库内全部合规技能。"
              autoComplete="off"
              spellCheck={false}
              value={state.skills ?? ""}
              onChange={(event) => onEdit({ skills: event.target.value })}
              error={errors.skills}
            />
          ) : null}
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
        <p className="text-caption text-ink-2">
          固定参数对当前种类不生效，保存时不带；切回通用线协议它还在。
        </p>
      ) : null}
    </>
  );
}

export function AssistantEnvFields({
  state,
  errors,
  onEdit,
  inputs,
  failure,
}: FieldProps & { failure?: ReactNode }) {
  const claude = state.adapter === "claude-code";
  const openhands = state.adapter === "openhands";
  return (
    <div className="space-y-4 border-t border-border pt-4">
      <div>
        <h3 className="text-ui font-medium text-foreground">环境变量</h3>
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
            : openhands
              ? "一行一个名字。例如 OPENAI_API_KEY、OPENAI_BASE_URL。"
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
