import { Button, ConfirmButton, Notice, StatusBadge, Switch, TextInput } from "@nexus/ui-kit";
import { useEffect, useState, type FormEvent } from "react";
import {
  CLOSE_GATE_TITLE,
  CREDENTIAL_LINE,
  MODEL_SWITCH_HINT,
  credentialBadge,
  formDiffers,
  inspectionFormOf,
  modelPatchOf,
  withFieldNotes,
  withoutFieldError,
  type ActionFailure,
  type ConfigAction,
  type InspectionField,
  type InspectionForm,
  type InspectionFormErrors,
  type InspectionPatchBody,
  type InspectionStatus,
} from "../../lib/inspection.ts";
import { useDelayedFlag } from "../../lib/use-delayed-flag.ts";
import { Block, type BlockProps } from "./inspection-block.tsx";

export interface InspectionConfigProps extends BlockProps {
  /** 有一个请求在途：整块锁住（三个动作都改同一份配置，交叉着发会让响应和现状对不上）。 */
  locked: boolean;
  /** 小表单的保存在途。 */
  saving: boolean;
  /** 发改配置的请求；回了失败的样子就是没存上，回 null 是存上了（或者会话没了，已送回登录页）。 */
  onPatch: (action: ConfigAction, body: InspectionPatchBody) => Promise<ActionFailure | null>;
}

/** 失败提示的标题按动作说，同一个动作再做一次才顶掉它上一次的提示（同助手行）。 */
const FAILURE_TITLE: Record<ConfigAction, string> = {
  gate: "改闸没有成",
  model: "开关模型层没有成",
  form: "保存没有成",
};

/**
 * 「安检」一栏的配置那一块（设计 12「配置那一块」，2026-12-03 T-0096）：闸、模型层开关、地址超时阈值的小表单、凭据那一行。
 * - 关闸要点两下（规格 IN-33）：第一下进确认态并在栏内常显后果，8 秒内不点第二下自己复原（ConfirmButton 的缺省）；开闸点一下。
 * - 模型层开关点一下就发。
 * - 小表单三个框共用一只「保存」，只发和现状不同的键，没有不同的按钮点不动。
 * - 凭据那一行只有一句和徽章，没有输入框：凭据不经页面（规格 IN-10）。
 * 请求在 inspection-panel.tsx 里发（它管缓存），这里只管表单、确认态和各自的失败；全程不用浏览器原生对话框。
 */
export function InspectionConfig(props: InspectionConfigProps) {
  return (
    <Block title="配置" status={props.status} placeholder={props.placeholder}>
      {props.status === undefined ? null : (
        <ConfigBody
          status={props.status}
          locked={props.locked}
          saving={props.saving}
          onPatch={props.onPatch}
        />
      )}
    </Block>
  );
}

function ConfigBody({
  status,
  locked,
  saving,
  onPatch,
}: {
  status: InspectionStatus;
  locked: boolean;
  saving: boolean;
  onPatch: InspectionConfigProps["onPatch"];
}) {
  const { config } = status;
  const [form, setForm] = useState<InspectionForm>(() => inspectionFormOf(config.model));
  const [pageErrors, setPageErrors] = useState<InspectionFormErrors>({});
  const [failures, setFailures] = useState<Partial<Record<ConfigAction, ActionFailure>>>({});
  const [armed, setArmed] = useState(false);
  const saveBusy = useDelayedFlag(saving);

  // 服务器上的配置变了（自己存了、或者别的管理员改了），表单跟着回到现状——存了地址之后框里就是规范形式；
  // 三个值没变时人正在填的内容留着，10 秒一轮的重取不打断他。
  const { url, timeoutMs, threshold } = config.model;
  useEffect(() => {
    setForm(inspectionFormOf(config.model));
    // 框里的内容整份换成了现状：下面那几句说的是换掉之前的内容，一并收（没有这一句，别的管理员改一次配置，
    // 已经不成立的红句还会挂在合法的框下面）。空表原样留着，不为它多画一遍。
    setPageErrors((current) => (Object.keys(current).length === 0 ? current : {}));
  }, [url, timeoutMs, threshold]);

  const dirty = formDiffers(config.model, form);

  const edit = (field: InspectionField, value: string): void => {
    setForm((current) => ({ ...current, [field]: value }));
    // 人改了这个框，它下面那句就撤——页面自己拦的、服务器说的都一样，值一变就清那一条（同建号对话框；审查 T-0104 D-03，
    // 2026-12-03：以前服务器说的那句留到下一次保存才换，改对了还见红，改回现状之后保存点不动、没处可清）。
    setPageErrors((current) => withoutFieldError(current, field));
  };

  const patchAction = async (action: ConfigAction, body: InspectionPatchBody): Promise<void> => {
    setFailures((current) => {
      const next = { ...current };
      delete next[action];
      return next;
    });
    const failure = await onPatch(action, body);
    if (failure === null) return;
    // 400 挨到字段旁的几句记进框下面那张表（见 edit）：显示在字段旁的话，撤的规矩也跟着字段走。
    if (action === "form") setPageErrors((current) => withFieldNotes(current, failure.fields));
    setFailures((current) => ({ ...current, [action]: failure }));
  };

  const closeGate = (): void => {
    setArmed(false);
    void patchAction("gate", { enabled: false });
  };
  const openGate = (): void => void patchAction("gate", { enabled: true });
  const toggleModel = (enabled: boolean): void => void patchAction("model", { model: { enabled } });

  // 确认态跟着闸的现状走（审查 T-0104 D-05，2026-12-03）：确认态的 8 秒里轮询带回「闸被别处关了」，「关闸」被「开闸」
  // 替掉，确认按钮卸载时不调 onReset，armed 就一直是真，后果那一句挂到下一次进确认态。闸关着就没有确认态：
  // 画那一句时连 config.enabled 一起看（带回「闸已关」的这一次提交里就不画它）；config.enabled 变成假时再把 armed 翻回去
  // （只靠画的时候过滤不行：之后闸又开了，按钮是重新挂上的平时态，armed 还留着真的话，后果那一句会无端端出现）。
  useEffect(() => {
    if (!config.enabled) setArmed(false);
  }, [config.enabled]);

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (locked || !dirty) return;
    const { patch, errors } = modelPatchOf(config.model, form);
    // 这一提交页面拦下的几句，顶掉它们各自框下面原来那句；没被说到的框，它那句留着（那句话仍然成立：
    // 地址还是那个被拒的地址，只是这次提交先被超时那句拦住了，请求没发）。人改了哪个框，哪句才撤（见 edit）。
    setPageErrors((current) => withFieldNotes(current, errors));
    // 页面自己拦下的（不是数）：不发，话挨着框说。
    if (Object.keys(errors).length > 0) return;
    // 写法变了、数值没变（6000.0）：不发，框里回到现状的写法。
    if (patch === undefined) {
      setForm(inspectionFormOf(config.model));
      return;
    }
    void patchAction("form", { model: patch });
  };

  const credential = credentialBadge(status.model.credentialSet);
  // 框下面那句只认一张表：页面自己拦的、服务器 400 说的都在里面（服务器说的那句并进来了，审查 D-03）。
  const fieldError = (field: InspectionField): string | undefined => pageErrors[field];
  const notes = (["gate", "model", "form"] as const).flatMap((action) => {
    const failure = failures[action];
    // 400 的几条全挨到字段旁去了时，块里这一条没有话可说，就不画
    // （2026-12-03 截图实弹：地址填成 ftp://x 时字段旁有了红字，块里还多出一条只有标题的空错误条）。
    if (failure === undefined || failure.detail === "") return [];
    return [{ action, failure }];
  });

  return (
    <div className="mt-4 space-y-5">
      {/* 闸：开着才画「关闸」（两下），关着才画「开闸」（一下）。 */}
      <div className="space-y-2">
        {config.enabled ? (
          <ConfirmButton
            // 红字只在平时给（同移除按钮）：确认态换成 destructive 变体，红字的类名会盖掉它的白字。
            {...(armed ? {} : { className: "text-destructive" })}
            confirmLabel="再点一次确认关闸"
            confirmTitle={CLOSE_GATE_TITLE}
            disabled={locked}
            onConfirm={closeGate}
            onArm={() => setArmed(true)}
            onReset={() => setArmed(false)}
          >
            关闸
          </ConfirmButton>
        ) : (
          <Button variant="secondary" disabled={locked} onClick={openGate}>
            开闸
          </Button>
        )}
        {/* 第一下之后：后果在栏内常显，不只在悬停标题里。闸已被别处关掉时不画（见上面确认态跟着现状走那段）。 */}
        {armed && config.enabled ? (
          <Notice tone="info" title="关闸之前">
            {`${CLOSE_GATE_TITLE}。`}
          </Notice>
        ) : null}
      </div>

      <Switch
        label="模型层"
        hint={MODEL_SWITCH_HINT}
        checked={config.model.enabled}
        onCheckedChange={toggleModel}
        disabled={locked}
      />

      {/* 宽屏四个一排（地址占剩下的宽度），窄屏各占一整行、按钮折到表单下面（设计 12「窄窗口」）。
          按顶对齐、不按底对齐（审查 T-0104 D-04，2026-12-03）：三句提示折的行数不一样，按底对齐时框被顶得高低不齐，
          保存对着提示的底边。保存按钮下沉一个「标签加间距」的高度（标签一行 1.375rem 加 0.375rem 的间距，同 TextInput
          自己的结构：mt-7 正是这两个数之和），和三个框的顶边齐；提示折几行都不参与对齐。两句提示也缩成一行，不折出孤字。 */}
      <form className="space-y-4" noValidate onSubmit={submit}>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-[minmax(0,1fr)_10rem_10rem_auto] md:items-start">
          <TextInput
            label="地址"
            name="inspection-url"
            placeholder="例如 http://主机:端口"
            hint="留空表示还没配。"
            autoComplete="off"
            spellCheck={false}
            value={form.url}
            onChange={(event) => edit("url", event.target.value)}
            error={fieldError("url")}
          />
          <TextInput
            label="超时（毫秒）"
            name="inspection-timeout"
            hint="问一次最多等多久。"
            inputMode="numeric"
            autoComplete="off"
            value={form.timeoutMs}
            onChange={(event) => edit("timeoutMs", event.target.value)}
            error={fieldError("timeoutMs")}
          />
          <TextInput
            label="阈值"
            name="inspection-threshold"
            hint="也叫疑似线。"
            inputMode="decimal"
            autoComplete="off"
            value={form.threshold}
            onChange={(event) => edit("threshold", event.target.value)}
            error={fieldError("threshold")}
          />
          <div className="flex md:mt-7 md:justify-end">
            <Button type="submit" disabled={locked || !dirty} aria-busy={saving}>
              {saveBusy ? "正在保存…" : "保存"}
            </Button>
          </div>
        </div>
      </form>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <p className="text-ui text-ink-2">{CREDENTIAL_LINE}</p>
        <StatusBadge tone={credential.tone} className="shrink-0">
          {credential.label}
        </StatusBadge>
      </div>

      {/* 三个动作的失败各记各的，常显在它们共用的这一块里。 */}
      {notes.map(({ action, failure }) => (
        <Notice
          key={action}
          tone="error"
          title={`${FAILURE_TITLE[action]}：${failure.title}`}
          requestId={failure.requestId}
        >
          {failure.detail}
        </Notice>
      ))}
    </div>
  );
}
