import { TextArea, TextInput } from "@nexus/ui-kit";
import { useRef, type RefObject } from "react";
import type { ServerFormField, ServerFormErrors, ServerFormState } from "../../lib/server-form.ts";

/**
 * 登记和编辑表单的输入框（设计 06a「页面」，2026-11-30 T-0050）。从对话框里拆出来是为了那个文件的 400 行上限：
 * 对话框只留保存分几步的逻辑，这里只有输入框和它们的写法。
 */
export interface ServerFormInputs {
  name: RefObject<HTMLInputElement | null>;
  baseUrl: RefObject<HTMLInputElement | null>;
  avatar: RefObject<HTMLInputElement | null>;
  note: RefObject<HTMLTextAreaElement | null>;
  user: RefObject<HTMLInputElement | null>;
  host: RefObject<HTMLInputElement | null>;
  port: RefObject<HTMLInputElement | null>;
  appRoot: RefObject<HTMLInputElement | null>;
}

/** 八个输入框的引用：校验没过时把焦点送到出错的那个框。 */
export function useServerFormInputs(): ServerFormInputs {
  return {
    name: useRef<HTMLInputElement>(null),
    baseUrl: useRef<HTMLInputElement>(null),
    avatar: useRef<HTMLInputElement>(null),
    note: useRef<HTMLTextAreaElement>(null),
    user: useRef<HTMLInputElement>(null),
    host: useRef<HTMLInputElement>(null),
    port: useRef<HTMLInputElement>(null),
    appRoot: useRef<HTMLInputElement>(null),
  };
}

interface FieldProps {
  state: ServerFormState;
  errors: ServerFormErrors;
  onEdit: (field: ServerFormField, value: string) => void;
  inputs: ServerFormInputs;
}

/** 名字、头像字、入口地址、备注。locked：登记那一步已经成了，这四样不能再改（登记不会发第二遍）。 */
export function ServerBasicsFields({
  state,
  errors,
  onEdit,
  inputs,
  locked = false,
}: FieldProps & { locked?: boolean }) {
  return (
    <>
      {/* 名字占满，头像字一列定宽（宽度用刻度名，不写数值，ADR 0004）；窄到放不下时头像字折到下一行。 */}
      <div className="flex flex-wrap items-start gap-4">
        <div className="min-w-0 flex-1 basis-48">
          <TextInput
            ref={inputs.name}
            data-autofocus
            label="名字"
            name="name"
            hint="1 到 64 个字，全平台唯一，不分大小写。"
            autoComplete="off"
            spellCheck={false}
            disabled={locked}
            value={state.name}
            onChange={(event) => onEdit("name", event.target.value)}
            error={errors.name}
          />
        </div>
        <div className="w-28 shrink-0">
          <TextInput
            ref={inputs.avatar}
            label="头像字"
            name="avatar"
            hint="最多 2 个字。"
            autoComplete="off"
            spellCheck={false}
            disabled={locked}
            value={state.avatar}
            onChange={(event) => onEdit("avatar", event.target.value)}
            error={errors.avatar}
          />
        </div>
      </div>
      <TextInput
        ref={inputs.baseUrl}
        label="入口地址"
        name="baseUrl"
        placeholder="https://app.example.com"
        hint="这台面对用户的入口，卡上有「打开生产面」。留空表示没有。"
        autoComplete="off"
        spellCheck={false}
        disabled={locked}
        value={state.baseUrl}
        onChange={(event) => onEdit("baseUrl", event.target.value)}
        error={errors.baseUrl}
      />
      <TextArea
        ref={inputs.note}
        label="备注"
        name="note"
        rows={2}
        hint="给自己和同事看的说明。"
        disabled={locked}
        value={state.note}
        onChange={(event) => onEdit("note", event.target.value)}
        error={errors.note}
      />
    </>
  );
}

/** 「连接」一小节：连接档案（用户、主机、端口）和应用根目录。只有管理员填得到、看得到（规格 RL-06）。 */
export function ServerConnectionFields({ state, errors, onEdit, inputs }: FieldProps) {
  return (
    <div className="space-y-4 border-t border-border pt-4">
      <div>
        <h3 className="text-ui font-medium text-foreground">连接</h3>
        <p className="text-caption text-ink-2">
          平台连这台服务器用的档案，只有管理员看得到。不连这台就都留空。
        </p>
      </div>
      <TextInput
        ref={inputs.user}
        label="用户"
        name="user"
        placeholder="deploy"
        hint="服务器上的登录名，不是这里的账号。字母、数字、下划线、点、连字符。"
        autoComplete="off"
        spellCheck={false}
        value={state.user}
        onChange={(event) => onEdit("user", event.target.value)}
        error={errors.user}
      />
      {/* 主机占满，端口一列定宽；同上，窄到放不下时端口折到下一行。 */}
      <div className="flex flex-wrap items-start gap-4">
        <div className="min-w-0 flex-1 basis-48">
          <TextInput
            ref={inputs.host}
            label="主机"
            name="host"
            placeholder="10.0.0.1 或 host.example.com"
            autoComplete="off"
            spellCheck={false}
            value={state.host}
            onChange={(event) => onEdit("host", event.target.value)}
            error={errors.host}
          />
        </div>
        <div className="w-28 shrink-0">
          <TextInput
            ref={inputs.port}
            label="端口"
            name="port"
            inputMode="numeric"
            autoComplete="off"
            value={state.port}
            onChange={(event) => onEdit("port", event.target.value)}
            error={errors.port}
          />
        </div>
      </div>
      <TextInput
        ref={inputs.appRoot}
        label="应用根目录"
        name="appRoot"
        placeholder="/srv/nexus"
        hint="发布时工程在这台服务器上的目录。留空表示还没定。"
        autoComplete="off"
        spellCheck={false}
        value={state.appRoot}
        onChange={(event) => onEdit("appRoot", event.target.value)}
        error={errors.appRoot}
      />
    </div>
  );
}
