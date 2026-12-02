import { ConfirmButton, ItemMeta, Notice } from "@nexus/ui-kit";
import { useEffect, useRef, useState } from "react";
import { api, callApi } from "../../lib/api.ts";
import { explainFailure, type Explanation } from "../../lib/failure.ts";
import type { AccessToken } from "../../lib/git-access.ts";
import { formatLocalTime } from "../../lib/time.ts";

export interface TokenRowProps {
  token: AccessToken;
  /** 吊销成了：清单里这一行消失。 */
  onRevoked: (id: string) => void;
  /** 登录没了：交还给页面，它会把人送回登录页。 */
  onSessionExpired: () => void;
}

/** 吊销的后果：确认态里悬停可见、读屏软件会念；第一下之后行内也常显这一句。 */
export const REVOKE_TITLE = "吊销后用它的 Git 客户端立刻推不了、拉不了；要用就重新建一个";
/** 从没用过的令牌，「上次用的时间」那一格写这句（规格 GA-33）。 */
export const NEVER_USED_TEXT = "还没用过";

/** 给人看的时间，悬停给完整的标准格式（同工程详情页）。 */
function Moment({ value }: { value: string }) {
  return (
    <time dateTime={value} title={value} className="font-mono tabular-nums">
      {formatLocalTime(value)}
    </time>
  );
}

/**
 * 访问令牌清单的一行（设计 07「页面」，规格 GA-31、GA-33，2026-12-03 T-0075）：名字、建的时间、上次用的时间，
 * 行尾「吊销」要点两下。失败原因常显在那一行。
 * 宽屏一行站开；窄于 768 像素折成一列：名字、两个时间、动作从上到下（AGENTS.md：每个页面窄屏也要能用）。
 * 失败只记「吊销」这一个动作的：这一行只有它一个动作。
 */
export function TokenRow({ token, onRevoked, onSessionExpired }: TokenRowProps) {
  const [revoking, setRevoking] = useState(false);
  const [armed, setArmed] = useState(false);
  const [failure, setFailure] = useState<Explanation | null>(null);
  // 在途的标记：和界面上的锁分开，请求还没回来时第二次点击当场拒绝，不等界面重画。
  const inFlight = useRef(false);
  // 卸载之后不再改状态。
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const revoke = async (): Promise<void> => {
    if (inFlight.current) return;
    inFlight.current = true;
    setRevoking(true);
    setArmed(false);
    setFailure(null);
    const result = await callApi(() =>
      api.DELETE("/api/v1/access-tokens/{tokenId}", {
        params: { path: { tokenId: token.id } },
      }),
    );
    inFlight.current = false;
    if (!mounted.current) return;
    setRevoking(false);
    if (result.ok) {
      onRevoked(token.id);
      return;
    }
    if (result.failure.code === "auth_required") {
      onSessionExpired();
      return;
    }
    // 已经不在了（别的窗口吊销过）、或者不是自己的：都照 404 那句说，这一行留着，人可以刷新看现状。
    setFailure(explainFailure(result.failure, result.details));
  };

  return (
    <li className="rounded-control px-3 py-2">
      <div className="flex flex-col gap-2 md:flex-row md:items-center md:gap-3">
        <div className="min-w-0 flex-1">
          <div className="truncate text-ui font-medium text-foreground">{token.name}</div>
        </div>
        <div className="flex flex-col gap-0.5 md:flex-row md:items-center md:gap-3">
          <ItemMeta>
            建于 <Moment value={token.createdAt} />
          </ItemMeta>
          <ItemMeta>
            {token.lastUsedAt === null ? (
              NEVER_USED_TEXT
            ) : (
              <>
                上次用 <Moment value={token.lastUsedAt} />
              </>
            )}
          </ItemMeta>
        </div>
        <ConfirmButton
          size="sm"
          // 红字只在平时给（同助手清单的「移除」）：确认态换成 destructive 变体，红字的类名会盖掉它的白字。
          {...(armed ? {} : { className: "text-destructive" })}
          disabled={revoking}
          aria-busy={revoking}
          onConfirm={() => void revoke()}
          onArm={() => setArmed(true)}
          onReset={() => setArmed(false)}
          confirmLabel="再点一次确认"
          confirmTitle={REVOKE_TITLE}
        >
          {revoking ? "正在吊销…" : "吊销"}
        </ConfirmButton>
      </div>

      {/* 第一下之后：后果在行内常显，不只在悬停标题里（设计 07「页面」：要点两下才生效）。 */}
      {armed ? (
        <Notice tone="info" title="吊销之前" className="mt-2">
          {REVOKE_TITLE}。
        </Notice>
      ) : null}
      {failure !== null ? (
        <Notice
          tone="error"
          title={`吊销没有成：${failure.title}`}
          requestId={failure.requestId}
          className="mt-2"
        >
          {failure.detail}
        </Notice>
      ) : null}
    </li>
  );
}
