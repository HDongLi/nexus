import { Menu, MenuItem, buttonClass, type ToastItem } from "@nexus/ui-kit";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { ArrowUpRight, ChevronDown, KeyRound, KeySquare, LogOut, ShieldCheck } from "lucide-react";
import { useRef, useState } from "react";
import { ChangePasswordDialog } from "./change-password-dialog.tsx";
import { api, callApi } from "../lib/api.ts";
import { LOGIN_PATH } from "../lib/auth-gate.ts";
import { explainFailure } from "../lib/failure.ts";
import { meQuery, useExpireSession, type CurrentUser } from "../lib/session.ts";

/** 是不是汉字（中日韩统一表意文字那一段，0x3400 到 0x9fff）。 */
function isIdeograph(letter: string): boolean {
  const code = letter.codePointAt(0);
  return code !== undefined && code >= 0x3400 && code <= 0x9fff;
}

/** 头像里的那一个字：西文名取首字母；中文名取最后一个字，中文里习惯这么称呼一个人。 */
export function avatarLetter(name: string): string {
  const letters = Array.from(name.trim());
  const first = letters[0];
  if (first === undefined) return "?";
  const last = letters.at(-1);
  return letters.length > 1 && last !== undefined && isIdeograph(last) ? last : first.toUpperCase();
}

/** 侧栏底部的当前用户：点开是（启用跨面桥的 Prod 面）「开发者工作台」、「改密」、「访问令牌」、「退出登录」。 */
export function AccountMenu({
  user,
  onNotice,
  canJumpToDev,
  onJumpToDev,
}: {
  user: CurrentUser;
  onNotice: (toast: Omit<ToastItem, "id">) => void;
  canJumpToDev?: boolean | undefined;
  onJumpToDev?: (() => void) | undefined;
}) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const leaving = useRef(false);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const queryClient = useQueryClient();
  const router = useRouter();
  const expire = useExpireSession();
  const name = user.displayName.trim() === "" ? user.username : user.displayName;
  const hasHandle = name !== user.username;

  // 退出改走 OIDC 联动登出接口（规格 PA-20、PA-27，2026-12-07 W2-P1-FE）：
  // 服务端按会话来源决定是否返回真 OIDC_ISSUER 注销地址；非空则整页跳转联动注销，否则清缓存回登录页。
  const leave = async (): Promise<void> => {
    if (leaving.current) return;
    leaving.current = true;
    const result = await callApi(() => api.POST("/api/v1/auth/oidc/logout"));
    leaving.current = false;
    // 401 也算退出了：服务端本来就没有这条会话，本地缓存清掉回登录页即可。
    if (!result.ok && result.failure.code !== "auth_required") {
      // 没退成多半是后端连不上：会话还在，人还登录着，留在原地把原因说出来。
      const text = explainFailure(result.failure, result.details);
      onNotice({
        tone: "error",
        title: "没有退出",
        detail: result.failure.code === "network_error" ? "连不上服务器，稍后再试。" : text.detail,
      });
      return;
    }
    // 先忘掉这个人再去登录页或 IdP：登录页看见缓存里还有人，会把人原路送回来。
    queryClient.removeQueries({ queryKey: meQuery.queryKey });
    if (result.ok && result.data.endSessionUrl !== null) {
      window.location.assign(result.data.endSessionUrl);
      return;
    }
    await router.navigate({ to: LOGIN_PATH, replace: true });
    queryClient.clear();
  };

  return (
    <>
      <Menu
        label="账号菜单"
        trigger={(props) => (
          <button
            {...props}
            className={buttonClass(
              { variant: "ghost" },
              "h-auto w-full justify-start gap-2.5 px-2 py-2 text-left",
            )}
          >
            <span
              aria-hidden="true"
              className="flex size-8 shrink-0 select-none items-center justify-center rounded-full bg-fill-strong text-ui font-semibold text-foreground"
            >
              {avatarLetter(name)}
            </span>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="flex min-w-0 items-center gap-1.5 text-foreground">
                <span className="truncate font-medium">{name}</span>
                {user.isAdmin ? (
                  <ShieldCheck aria-label="管理员" className="shrink-0 text-ink-3" />
                ) : null}
              </span>
              {hasHandle ? (
                <span className="truncate text-caption text-ink-3">{user.username}</span>
              ) : null}
            </span>
            <ChevronDown aria-hidden="true" className="shrink-0 text-ink-3" />
          </button>
        )}
      >
        {/* 不写菜单抬头：按钮上已经是这个人和他的标记，抬头只会把同样的话再说一遍。 */}
        {canJumpToDev === true ? (
          <MenuItem icon={<ArrowUpRight aria-hidden="true" />} onSelect={() => onJumpToDev?.()}>
            开发者工作台
          </MenuItem>
        ) : null}
        <MenuItem icon={<KeyRound />} onSelect={() => setPasswordOpen(true)}>
          修改口令
        </MenuItem>
        {/* 访问令牌是每个人的事，和「修改口令」并列（设计 07「页面」，2026-12-03 T-0075）：进独立的一页，
            不做成对话框——建成后要把只显示一次的原文摆给人看、便于复制，对话框一关就没了。 */}
        <MenuItem
          icon={<KeySquare />}
          onSelect={() => void router.navigate({ to: "/access-tokens" })}
        >
          访问令牌
        </MenuItem>
        <MenuItem icon={<LogOut />} onSelect={() => void leave()}>
          退出登录
        </MenuItem>
      </Menu>
      {passwordOpen ? (
        <ChangePasswordDialog
          returnFocusTo={buttonRef}
          onClose={() => setPasswordOpen(false)}
          onChanged={() => {
            setPasswordOpen(false);
            onNotice({
              tone: "success",
              title: "口令已更新",
              detail: "其它设备上的登录已失效。",
            });
          }}
          onSessionExpired={() => {
            setPasswordOpen(false);
            expire();
          }}
        />
      ) : null}
    </>
  );
}
