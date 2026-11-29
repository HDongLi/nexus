import { Button, ConfirmButton, ItemAvatar, Notice, StatusBadge, buttonClass } from "@nexus/ui-kit";
import { ExternalLink } from "lucide-react";
import type { ReactNode } from "react";
import type { Explanation } from "../../lib/failure.ts";
import {
  reachabilityInfo,
  serverLetter,
  type Server,
  type ServerSettings,
  type VerifyNote,
} from "../../lib/servers.ts";

/** 移除的后果（规格 RL-67）：第一下之后悬停可见，读屏软件会念。这一波还没有绑定行，第二波再补「要先移走绑定」。 */
export const REMOVE_TITLE = "移除后这台服务器从清单里消失，用户组的认领关系一并删掉";

export interface ServerCardProps {
  server: Server;
  /**
   * 管理员的卡：画动作行。假就只画头和绑定行——取数和请求都不在这张卡里，
   * 管理员的取数住在 admin 为真才挂载的那一层（admin-server-card.tsx），非管理员的页面根本不挂它。
   */
  admin: boolean;
  /** 这台的连接设置：管理员那张卡里取到了才有。取到了，没探过的那台说得出「没配置」。 */
  settings?: ServerSettings | undefined;
  /** 绑定行：第二波从上面插进来（设计 06b），卡不用改。这一波不传，是空的。 */
  bindings?: ReactNode;
  /** 验证连接的结果：常显在结果条，到下一次验证才换。 */
  note?: VerifyNote | null | undefined;
  /** 这张卡上别的请求的失败（验证连接、移除）：常显在结果条。 */
  failure?: Explanation | null | undefined;
  /** 连接设置没取到（管理员那张卡）：也常显在结果条。 */
  settingsFailure?: Explanation | null | undefined;
  /** 连接设置还在取、或者没取到：不让人编辑——表单预填不了，存一下会把档案清空。 */
  canEdit?: boolean;
  /** 验证连接在途：动作行锁住，「验证连接」的字换成「正在验证…」（至多 10 秒，规格 RL-20）。 */
  verifying?: boolean;
  /** 移除在途：动作行锁住。 */
  removing?: boolean;
  onVerify?: () => void;
  onEdit?: () => void;
  onRemove?: () => void;
}

/**
 * 服务器卡（设计 06a「页面」，规格 RL-65）：从上到下四块——头、绑定行、管理员的动作行、结果条。
 * 卡本身不取数（2026-11-30 T-0050）：数据从上面递进来，第二波把绑定行的数据从发布模块的路由取来插进插槽，卡不用改。
 * 验活三样在头上：通是绿点，连不上是红点、带「上次连得上」的时刻，没探过是灰点（lib/servers.ts 的 reachabilityInfo）。
 */
export function ServerCard({
  server,
  admin,
  settings,
  bindings,
  note,
  failure,
  settingsFailure,
  canEdit = true,
  verifying = false,
  removing = false,
  onVerify,
  onEdit,
  onRemove,
}: ServerCardProps) {
  const badge = reachabilityInfo(server, settings);
  // 一个请求在途时整行锁住：验证连接和移除不对着同一张卡交叉。
  const locked = verifying || removing;
  return (
    <li className="rounded-card border border-border px-4 py-3">
      {/* 头：头像字、名字、验活徽章、「打开生产面」。 */}
      <div className="flex flex-wrap items-center gap-3">
        <ItemAvatar letter={serverLetter(server)} />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="truncate text-ui font-medium text-foreground">{server.name}</span>
            <StatusBadge tone={badge.tone} className="shrink-0">
              {badge.label}
            </StatusBadge>
          </div>
          {/* 备注是管理员写给自己和同事看的说明（设计 06a 的头上没列它，不放出来就只有编辑时才看得到）：
              最多三行，长的悬停看全的。 */}
          {server.note !== "" ? (
            <p
              title={server.note}
              className="mt-0.5 line-clamp-3 whitespace-pre-wrap break-words text-caption text-ink-2"
            >
              {server.note}
            </p>
          ) : null}
        </div>
        {server.baseUrl !== "" ? (
          // 新标签页打开入口地址，不带任何票（规格 RL-65）：地址就是服务器存的那个，页面不往上添参数。
          // noopener：新页面拿不到这一页的 window，也就拿不到这一页的任何东西。
          // 窄屏（md 断点，同侧栏抽屉）让它自己占一行、靠左：挤在名字同一行会把名字截掉半截（2026-11-30 端到端 430 像素截图）。
          <a
            href={server.baseUrl}
            target="_blank"
            rel="noopener noreferrer"
            className={buttonClass(
              { variant: "ghost", size: "sm" },
              "max-md:basis-full max-md:justify-start",
            )}
          >
            <ExternalLink />
            打开生产面
          </a>
        ) : null}
      </div>

      {/* 绑定行：第二波从上面插进来。 */}
      {bindings}

      {admin ? (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <Button
            variant="ghost"
            size="sm"
            disabled={locked || !canEdit}
            title={canEdit ? undefined : "连接设置还没取到，取到了才能编辑"}
            onClick={onEdit}
          >
            编辑
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={locked}
            aria-busy={verifying}
            onClick={onVerify}
          >
            {verifying ? "正在验证…" : "验证连接"}
          </Button>
          <ConfirmButton
            size="sm"
            className="text-destructive"
            disabled={locked}
            onConfirm={() => onRemove?.()}
            confirmLabel="再点一次确认"
            confirmTitle={REMOVE_TITLE}
          >
            移除
          </ConfirmButton>
        </div>
      ) : null}

      {/* 结果条：验证连接的结果常显；别的请求失败也在这里。 */}
      {note ? (
        <Notice tone={note.tone} title={note.title} className="mt-2">
          {note.detail}
        </Notice>
      ) : null}
      {failure ? (
        <Notice tone="error" title={failure.title} requestId={failure.requestId} className="mt-2">
          {failure.detail}
        </Notice>
      ) : null}
      {settingsFailure ? (
        <Notice
          tone="error"
          title="连接设置拉取失败"
          requestId={settingsFailure.requestId}
          className="mt-2"
        >
          {settingsFailure.detail}
        </Notice>
      ) : null}
    </li>
  );
}
