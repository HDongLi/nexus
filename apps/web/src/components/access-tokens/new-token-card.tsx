import { Button, CopyButton, InlineCode, Panel } from "@nexus/ui-kit";

export interface NewTokenCardProps {
  /** 刚建成的令牌的名字。 */
  name: string;
  /**
   * 原文。它只在父组件的本地状态里（设计 07「页面」）：不进查询缓存、不进本地存储，刷新页面就没了。
   * 这张卡卸载（人点了「我记下了」、或者离开了这一页）它就随之丢掉，所以卡上写明「只显示这一次」。
   */
  secret: string;
  /** 人说记下了：卡收起，原文从内存里丢掉。 */
  onDismiss: () => void;
}

/** 两句必写的话（规格 GA-33），端到端按原句找，别改字。 */
export const SHOWN_ONCE_TEXT = "只显示这一次，关掉就再也看不到。";
export const GIT_PASSWORD_TEXT = "Git 问口令时填它，用户名随意。";

/**
 * 刚建成的访问令牌的卡（设计 07「页面」，规格 GA-29、GA-33，2026-12-03 T-0075）：原文放在代码框里，
 * 旁边一键复制，两句说明。做成页面上的卡而不是对话框：对话框一关原文就没了，而它只显示这一次。
 * 原文是 49 个字符的等宽串：窄窗口里一行放不下，所以允许折行、 anywhere 断开，不撑宽页面。
 */
export function NewTokenCard({ name, secret, onDismiss }: NewTokenCardProps) {
  return (
    <Panel
      title="建好了：原文只显示这一次"
      aria-label="新建的访问令牌"
      // 一圈淡绿的边，和平常的卡分开：这是这一页此刻最要紧的东西（颜色只用有名字的类，决策记录 0004）。
      className="border border-success/25"
    >
      <div className="space-y-3">
        <p className="text-ink-2">
          「{name}」建好了。下面这串是它的原文，{SHOWN_ONCE_TEXT}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <InlineCode className="max-w-full whitespace-normal break-all">{secret}</InlineCode>
          <CopyButton value={secret} />
        </div>
        <p className="text-ink-2">{GIT_PASSWORD_TEXT}</p>
        <div>
          <Button variant="secondary" onClick={onDismiss}>
            我记下了
          </Button>
        </div>
      </div>
    </Panel>
  );
}
