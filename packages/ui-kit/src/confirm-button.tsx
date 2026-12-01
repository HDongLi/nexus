import { useEffect, useRef, useState } from "react";
import { Button, type ButtonProps } from "./button.tsx";
import { cn } from "./cn.ts";

export interface ConfirmButtonProps extends Omit<ButtonProps, "onClick" | "children"> {
  /** 要做的动作。第一下只进入确认态，第二下才走到这里。 */
  onConfirm: () => void;
  /** 确认态按钮上的字。 */
  confirmLabel?: string;
  /** 确认态里的一句后果（悬停可见、读屏软件会念）：危险动作要说清第二下会怎样。 */
  confirmTitle?: string;
  /** 多少毫秒没有第二下就自己复原。不给是 8000（缺省值的来历见组件里那一段）。 */
  resetMs?: number;
  /**
   * 进入确认态那一刻（2026-11-30 第 6 片第二波加，可省）：页面据此在按钮外面常显一句后果，
   * 或者开始取第二下之前要给人看的东西。不给时行为和从前一字不差。
   */
  onArm?: () => void;
  /** 自己复原那一刻（复原的时限到了；第二下确认、卸载都不算）。可省。 */
  onReset?: () => void;
  /**
   * 按住复原的计时（可省）：为真时复原的计时不走，翻假的那一刻才起算。
   * 页面要在确认态里先取一样东西（发布的预检至多 10 秒）、取到了才让人看第二下时用它——
   * 从第一下起算的话，内容还没到按钮就复原了（设计 06b「页面」）。
   */
  holdArm?: boolean;
  /** 平时（未进入确认态）按钮上的字。 */
  children: ButtonProps["children"];
}

/**
 * 两击确认钮（规格 G-42）：第一下变成「再点一次确认」，8 秒内没有第二下就自己复原。
 * 危险动作（删号、删组）走它，不用浏览器原生的 confirm——内嵌浏览器里原生对话框点不动
 * （实弹条款 2），而且原生框里那句话点完就没了，不符合「失败与后果要常显」的要求。
 * 确认态换成 destructive 变体：颜色说「下一步是危险的那一下」。
 * 2026-11-30（T-0053，设计 06b「页面」）只增三个可省的属性：onArm、onReset、holdArm——
 * 页面据此在按钮外面常显后果、把复原的计时的起算挪到「确认要给人看的东西到了」那一刻。
 * 三个都不给时，计时和回调与从前一字不差：第一下起算，到点复原，不调任何回调。
 * 2026-12-01（T-0066，规格 A-72 勘误）：复原的窗口从 3 秒改成 8 秒，只改缺省值。
 * 试用实弹量到 3.03 秒——犹豫一下按钮就复原，再点只是重新开始。队列 Q-58、发布 RL-67 同改；
 * 窗口写在这一处，各页面不各写一份。
 */
export function ConfirmButton({
  onConfirm,
  confirmLabel = "再点一次确认",
  confirmTitle,
  resetMs = 8000,
  onArm,
  onReset,
  holdArm = false,
  variant = "ghost",
  className,
  disabled,
  children,
  ...rest
}: ConfirmButtonProps) {
  const [armed, setArmed] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  // 最新的一份 onReset：计时到点时要调的是「现在」的这一份，不是起算那一刻闭包里的。
  const resetCallback = useRef(onReset);
  useEffect(() => {
    resetCallback.current = onReset;
  }, [onReset]);

  // 卸载时把定时器收掉，免得它回头改一个已经不存在的组件的状态。
  useEffect(
    () => () => {
      if (timer.current !== undefined) clearTimeout(timer.current);
    },
    [],
  );

  // 按住：holdArm 在确认态里为真时，把已经起算的计时清掉（页面常常是点了第一下之后才开始等要给人看的东西）。
  // 不带 holdArm 的用法这一段什么都不做。
  useEffect(() => {
    if (armed && holdArm && timer.current !== undefined) {
      clearTimeout(timer.current);
      timer.current = undefined;
    }
  }, [armed, holdArm]);

  const click = (): void => {
    if (armed) {
      if (timer.current !== undefined) clearTimeout(timer.current);
      timer.current = undefined;
      setArmed(false);
      onConfirm();
      return;
    }
    setArmed(true);
    onArm?.();
    // 按住时不起算：等 holdArm 翻假，由下面那个副作用从那一刻起算。
    if (holdArm) return;
    timer.current = window.setTimeout(() => {
      timer.current = undefined;
      setArmed(false);
      resetCallback.current?.();
    }, resetMs);
  };

  // 按住结束才起算复原的计时（确认态里、没按住、而计时的那一半还没起算）。
  // 不带 holdArm 的用法第一下已经起算，这里不重起；这一段和 click 里那段是同一个计时，为了只增不改没抽成函数。
  useEffect(() => {
    if (!armed || holdArm || timer.current !== undefined) return;
    timer.current = window.setTimeout(() => {
      timer.current = undefined;
      setArmed(false);
      resetCallback.current?.();
    }, resetMs);
  }, [armed, holdArm, resetMs]);

  return (
    <Button
      {...rest}
      type="button"
      disabled={disabled}
      variant={armed ? "destructive" : variant}
      className={cn(className)}
      onClick={click}
      aria-pressed={armed}
      title={armed ? confirmTitle : undefined}
      aria-label={
        armed
          ? confirmTitle !== undefined
            ? `${confirmLabel}。${confirmTitle}`
            : undefined
          : undefined
      }
    >
      {armed ? confirmLabel : children}
    </Button>
  );
}
