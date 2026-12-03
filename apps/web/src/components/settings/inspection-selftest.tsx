import { Button, Notice } from "@nexus/ui-kit";
import { useState } from "react";
import type { Explanation } from "../../lib/failure.ts";
import { selftestView, type Selftest } from "../../lib/inspection.ts";
import { useDelayedFlag } from "../../lib/use-delayed-flag.ts";
import { Block, type BlockProps } from "./inspection-block.tsx";

/** 自检一次的结局：成了带结果，请求本身失败了带原因；会话没了是 null（已经送回登录页）。 */
export type SelftestOutcome = { result: Selftest } | { failure: Explanation } | null;

export interface InspectionSelftestProps extends BlockProps {
  /** 自检自己在途：字换成「正在自检…」。 */
  busy: boolean;
  /**
   * 有请求在途（保存、关闸、开关模型层，或者自检自己）：按钮锁住，点不动。
   * 锁不对称时的实弹（审查 T-0104 D-02，2026-12-03）：别的动作在途时自检按钮还能点，点下去先把上一次的结果清掉，
   * 请求却被在途的标记当场拒掉——一次无效的点击吞掉了常显的结果，自检也没跑。run() 里也拦：禁用只管鼠标和键盘。
   */
  locked: boolean;
  onRun: () => Promise<SelftestOutcome>;
}

/**
 * 「安检」一栏的自检那一块（设计 12「自检那一块」，2026-12-03 T-0096）：一只按钮，结果常显到下一次点或刷新为止。
 * 自检不通过不是请求失败（规格 IN-18）：200 加 passed 假是一种结果，走结果条；只有请求本身失败了才是错误条。
 * 闸关着时照样能跑，结果里另起一句说清（规格 IN-19）。请求在 inspection-panel.tsx 里发。
 */
export function InspectionSelftest({
  status,
  placeholder,
  busy,
  locked,
  onRun,
}: InspectionSelftestProps) {
  const [result, setResult] = useState<Selftest | null>(null);
  const [failure, setFailure] = useState<Explanation | null>(null);
  // 在途超过一小会儿才换字：自检几毫秒就回来，「正在自检…」一闪即变比不变更难看（同 use-delayed-flag 的来由）；锁是当场就上的。
  const shownBusy = useDelayedFlag(busy);

  const run = async (): Promise<void> => {
    // 有请求在途就什么都不动：上一次的结果留着（见 locked 的说明）。
    if (locked || busy) return;
    // 上一次的结果到这一次点为止：点下去就换，不让旧的「通过」陪着一个在途的自检。
    setResult(null);
    setFailure(null);
    const outcome = await onRun();
    if (outcome === null) return;
    if ("result" in outcome) setResult(outcome.result);
    else setFailure(outcome.failure);
  };

  const view = result === null ? null : selftestView(result);
  return (
    <Block title="自检" status={status} placeholder={placeholder}>
      {status === undefined ? null : (
        <div className="mt-2 space-y-3">
          <p className="text-ui text-ink-2">
            拿两条内置的样例过一遍规则本身：一条带编造的凭据，该脱敏；一条正常的配置讨论，该原样。
            不调模型层，闸关着也能跑。
          </p>
          <Button disabled={locked || busy} aria-busy={busy} onClick={() => void run()}>
            {shownBusy ? "正在自检…" : "自检"}
          </Button>
          {view !== null ? (
            <Notice tone={view.tone} title={view.title}>
              {view.lines.map((line) => (
                <p key={line}>{line}</p>
              ))}
            </Notice>
          ) : null}
          {failure !== null ? (
            <Notice
              tone="error"
              title={`自检没有成：${failure.title}`}
              requestId={failure.requestId}
            >
              {failure.detail}
            </Notice>
          ) : null}
        </div>
      )}
    </Block>
  );
}
