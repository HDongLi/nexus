import { ItemList, Notice, Panel } from "@nexus/ui-kit";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, type Outcome } from "../../lib/api.ts";
import { explainFailure, type Explanation } from "../../lib/failure.ts";
import {
  accessTokensKey,
  prependToken,
  withoutToken,
  type AccessToken,
  type AccessTokenList,
  type CreatedToken,
} from "../../lib/git-access.ts";
import { useExpireSession } from "../../lib/session.ts";
import { useEndpoint } from "../../lib/use-endpoint.ts";
import { CreateTokenForm } from "./create-token-form.tsx";
import { NewTokenCard } from "./new-token-card.tsx";
import { TokenRow } from "./token-row.tsx";

/** 页面上的一句说明（设计 07「页面」）。 */
export const PANEL_DESCRIPTION =
  "在自己电脑上用 Git 克隆、推送工程时，拿访问令牌当口令。令牌只属于你，看不到你的登录；不用了就吊销。";
/** 空清单如实说：不显示成「加载中」。 */
export const EMPTY_TEXT = "还没有访问令牌。在上面起个名字建一个。";

/**
 * 访问令牌页的主体（设计 07「页面」，规格 GA-33，2026-12-03 T-0075）：从上到下是刚建成的原文卡（只在
 * 建成那一次有）、「新建」那一栏、自己的清单。
 * 取数走生成的客户端 GET /api/v1/access-tokens：进页面取一次，不轮询（令牌表没有别人在改）；改完刷新——
 * 先把接口回的那条换进缓存让界面立刻跟上，再作废重取，次序以服务器为准。
 * **原文不进任何缓存**：建令牌那一次的回体在表单里就被拆开，只有不带原文的令牌进清单缓存，原文只进这一块的
 * 本地状态给「只显示一次」那张卡；刷新页面就没了，本地存储从头到尾不碰（规格 GA-29）。
 */
export function AccessTokensPanel() {
  const queryClient = useQueryClient();
  const list = useEndpoint(accessTokensKey, () => api.GET("/api/v1/access-tokens"));
  const expire = useExpireSession();
  const [shown, setShown] = useState<{ name: string; secret: string } | null>(null);

  const writeList = (update: (tokens: AccessToken[]) => AccessToken[]): void => {
    queryClient.setQueryData<Outcome<AccessTokenList>>(accessTokensKey, (old) => {
      if (old === undefined || !old.ok) return old;
      return { ok: true, data: { accessTokens: update(old.data.accessTokens) } };
    });
  };
  const refresh = (): void => {
    void queryClient.invalidateQueries({ queryKey: accessTokensKey });
  };

  /** 建成了：原文给卡（只显示这一次），令牌换进清单最前面，再重取。 */
  const onCreated = (created: CreatedToken): void => {
    setShown({ name: created.accessToken.name, secret: created.secret });
    writeList((current) => prependToken(current, created.accessToken));
    refresh();
  };
  const onRevoked = (id: string): void => {
    writeList((current) => withoutToken(current, id));
    refresh();
  };
  const onSessionExpired = (): void => {
    setShown(null);
    expire();
  };

  const failure: Explanation | null =
    list.data && !list.data.ok ? explainFailure(list.data.failure, list.data.details) : null;
  const tokens = list.data?.ok === true ? list.data.data.accessTokens : undefined;

  return (
    <>
      {shown !== null ? (
        <NewTokenCard name={shown.name} secret={shown.secret} onDismiss={() => setShown(null)} />
      ) : null}
      <Panel title="新建令牌">
        <div className="space-y-3">
          <p className="text-ink-2">{PANEL_DESCRIPTION}</p>
          <CreateTokenForm onCreated={onCreated} onSessionExpired={onSessionExpired} />
        </div>
      </Panel>
      <Panel title="我的令牌">
        <div className="space-y-3">
          {/* 取失败如实说，不冒充「还没有」：清单没取到就不下结论。 */}
          {failure !== null ? (
            <Notice tone="error" title="令牌清单拉取失败" requestId={failure.requestId}>
              {failure.detail}
            </Notice>
          ) : null}
          {tokens !== undefined && tokens.length === 0 ? (
            <p className="py-4 text-center text-ink-2">{EMPTY_TEXT}</p>
          ) : null}
          {tokens !== undefined && tokens.length > 0 ? (
            <ItemList aria-label="访问令牌清单">
              {tokens.map((token) => (
                <TokenRow
                  key={token.id}
                  token={token}
                  onRevoked={onRevoked}
                  onSessionExpired={onSessionExpired}
                />
              ))}
            </ItemList>
          ) : null}
          {list.isPending ? <p className="text-ink-2">正在取访问令牌……</p> : null}
        </div>
      </Panel>
    </>
  );
}
