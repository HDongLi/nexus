import { openUpstream, requestJson, startFakeUpstream } from "@nexus/ai-gateway";
import { createRealTimers } from "@nexus/timers";
import https from "node:https";

/**
 * 「出站客户端直连绕过系统代理与 NODE_USE_ENV_PROXY=1」的子进程半边（GW-39，2026-12-06）。
 * 照 testing/inspection-proxy-child.ts 先例，在设了 NODE_USE_ENV_PROXY=1 与失效 HTTP_PROXY/HTTPS_PROXY
 * 的子进程里同时验 requestJson（http+https）与 openUpstream（http+https），并与内置 fetch 做对照。
 * 测试用自签证书（CN=127.0.0.1，公开测试件，仅用于本地回环 TLS 断言）。
 */

const KEY = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCElG1m2R2dCMEB
Z0t/NktY10RUZ5DJHRq1f5agm0rrKnvmnZtWBAiQGPLIQzGz/RYQ9c+TphzHTETQ
KCFsETpA4rnHuwfhSl9a+wgshysAiQRDW69J2MjvFaFZup/3ISBtrXibDCWysBxf
N/Nv4ajyfwdpdHBYgD2qvn+Y6ZOhcqAlgt6lMP6GwFW8pJ1FXaoRG7sTmtrdjVgk
/ltoJq1p0WENPlAnnVwUcg1/ajBAFkppI4eipPfgLWhvXO5THSpgRGEiKkYri67c
nuJc+kzGARPqytjK+/fkBOGddT+e3TYeQ41fn8vH/BfCVafNDxpiXD0v+dxsEBpn
JMuBdC1lAgMBAAECggEAHn+WeyZO7aTp4UzFzUnMI2/BxDje0aTkVAQ5vlB694Ya
Yn63ER50adGTaAYtFN6PiO9DBRAdZqtg2RGiPp3n7K07V3rq4SSesus0ginF9qWO
WYBp3m8EKhurtlx8F/mC4Dgbmm887NIedLkGQyKCHuah6dxjS7iUdwbDi4WP9H95
HMzkWr+3xg2oSUZiuuxG4Y6UvivFendAP7Zs/u9PfIr6n5tUdbShdEaddFU/+7M5
FjtbsI+EXeAZpZe7XkZkWMulhbHYaJhCk9DwRVYv1oAD8xGNc78q6J9TQBhYrciY
wA0tSPZOFPaly1MrdElyJfM+3HnTupWDr94J6E5KsQKBgQC4yrn7AJSSiC8gACy+
eeY2WvKZUaPxe6fWQpoY4oTPkv5JhO7KiAEzDj81vvDK5zWLpGum9Y0sKDPdMCQ4
8OdyH9n+M2wScoZ1TH/dP/MCuBsbkiwmtMrK0DhmZ6lrpj5oIUOhDdFwXsPOKp68
hnsM0oWZg97k6qOzvcb1eXrTDwKBgQC3qxpgbDvt1QrRxbpvLQUs+RuCIIEBDKQw
DigAI3qiV22P2ObIyAFhC37RlrlOPMV+sVpQ0U8jCxqhXGegbe44gM5loHBlIP+Z
8ZkkqKKtEtvxoyxfievq/gaOpVTzULG2RbZFvLkdEhAZMsPpuQMzZ6wsinjVD9X7
Y3HpNqIoSwKBgGGSSVkLGWe1mIxhCz8XxkJ1CxuBS/s5u4kaaZsyH8YqazIOirdN
0LRQlXefdizsoA03p8/kX8ItCBWGUdnu+YX843GhXTLwXaaZ2fnMxldtNoL8T2uw
klM8Vktb+MzqXpFE3xyu2yNmJiU5w87vgxFmJzzDsHFWo1FIp0D9/6hpAoGBAIKc
ddRuA6wc3WXR08Ot40lZGNvP241wfO4DkySOFm6N98bcuzm7KWfmsde/9KUTiGqR
GqXwQvOruNNZEARBSK/7wUr57hOshLfn3Dz6gzzK9Yf/vtVuEkv5O5aDMkcZclcp
efZbv9RRfQs+U53IyOLsbb769fSmH0h3LpFnHafDAoGAeBsNRSZXyWWiFXBmlO6j
8PBoadP0aWbYJL2RQbqlmuyKvdYBlGs8EcLXtpk9V/1dDU5CmVxItz8WGISOBOac
ZBkVo3AZL66NjM64jJ1Il2yJoMoPKyhNZ9NP3D46b8iW0A36REmpRPJCBPL/rHBd
OaIxzs4P0riOmYZEnuEfFXM=
-----END PRIVATE KEY-----`;
const CERT = `-----BEGIN CERTIFICATE-----
MIIDCzCCAfOgAwIBAgIUfx77BrFeVD1B5gpCmdoDah9pSVYwDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJMTI3LjAuMC4xMCAXDTIwMDEwMTAwMDAwMFoYDzIxMjYx
MTA5MDQyOTIxWjAUMRIwEAYDVQQDDAkxMjcuMC4wLjEwggEiMA0GCSqGSIb3DQEB
AQUAA4IBDwAwggEKAoIBAQCElG1m2R2dCMEBZ0t/NktY10RUZ5DJHRq1f5agm0rr
KnvmnZtWBAiQGPLIQzGz/RYQ9c+TphzHTETQKCFsETpA4rnHuwfhSl9a+wgshysA
iQRDW69J2MjvFaFZup/3ISBtrXibDCWysBxfN/Nv4ajyfwdpdHBYgD2qvn+Y6ZOh
cqAlgt6lMP6GwFW8pJ1FXaoRG7sTmtrdjVgk/ltoJq1p0WENPlAnnVwUcg1/ajBA
FkppI4eipPfgLWhvXO5THSpgRGEiKkYri67cnuJc+kzGARPqytjK+/fkBOGddT+e
3TYeQ41fn8vH/BfCVafNDxpiXD0v+dxsEBpnJMuBdC1lAgMBAAGjUzBRMA8GA1Ud
EQQIMAaHBH8AAAEwDwYDVR0TAQH/BAUwAwEB/zAOBgNVHQ8BAf8EBAMCAqQwHQYD
VR0OBBYEFLEtvwa4js6XxryWc0WSLxYZ2m5IMA0GCSqGSIb3DQEBCwUAA4IBAQAw
py5hDRMuF2vtH3zgcZQX/xQqTDHdboCBOhllrEGHY9LZR1UMp8bKpnAOY5N5edM3
ydvcoKn8iIirxUGv4OhZ63bl+W2JT5MWYX5Lhe5SOwf/Kujs3SSMDbeSvKBCDOQ+
NJBxQwXeEnXJbEMizcTQEx04OC394ciSsxFqSjhpj6+1PRlckfi0aV8EJJOZB4kz
SKYMr5gWVljeMsbBfgpm+Ux0EJwJpTrAT0x6Bz8av8DfT+Oa2XtwOIZwXCx6U3GE
uEgZOSp0lSiLMN97aFw5A5LsHl5o/oVFDltyMIA2rR+Hvta/iDeyQkaVDrZdb7+3
PrRsARBOmyixuJC7G0Q4
-----END CERTIFICATE-----`;

const TLS_MODELS = JSON.stringify({ data: [{ id: "tls-model" }] });

async function main(): Promise<void> {
  const timers = createRealTimers();
  const fake = await startFakeUpstream({ models: ["plain-model"] });
  const tls = https.createServer({ key: KEY, cert: CERT }, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(TLS_MODELS);
  });
  await new Promise<void>((resolve) => tls.listen(0, "127.0.0.1", () => resolve()));
  const tlsPort = (tls.address() as { port: number }).port;
  const tlsUrl = `https://127.0.0.1:${String(tlsPort)}/v1/models`;

  const tryJson = (url: string) =>
    requestJson({ url, method: "GET", timeoutMs: 5_000, maxBytes: 65_536, timers }).then(
      (r) => ({ status: r.status, json: r.json }),
      (e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }),
    );
  const tryStream = async (url: string) => {
    try {
      const h = await openUpstream({ url, method: "GET", timeoutMs: 5_000, timers });
      const text = await h.collectText(65_536);
      return { status: h.status, json: JSON.parse(text) as unknown };
    } catch (e: unknown) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  };
  const control = await fetch(`${fake.url}/models`)
    .then((r) => `fetch ${String(r.status)}`)
    .catch(
      (e: unknown) =>
        `fetch ERR ${e instanceof Error && e.cause instanceof Error ? ((e.cause as NodeJS.ErrnoException).code ?? e.cause.message) : String(e)}`,
    );

  const output = {
    switchOn: process.env.NODE_USE_ENV_PROXY,
    httpJson: await tryJson(`${fake.url}/models`),
    httpsJson: await tryJson(tlsUrl),
    httpStream: await tryStream(`${fake.url}/models`),
    httpsStream: await tryStream(tlsUrl),
    control,
  };
  process.stdout.write(`${JSON.stringify(output)}\n`);
  await new Promise<void>((resolve) => tls.close(() => resolve()));
  await fake.close();
}

void main();
