import { requestJson, startFakeModelLayer } from "@nexus/inspection";
import { createRealTimers } from "@nexus/timers";
import https from "node:https";

/**
 * 「出站客户端不读任何代理设置」的子进程那一半（规格 IN-27；设计 12「出站客户端」，2026-12-03 T-0095）。
 * 由 inspection-proxy.integration.test.ts 用 `node <本文件>` 起在一个设了 Node 环境代理开关的子进程里
 * （`NODE_USE_ENV_PROXY=1`、`HTTP_PROXY`/`HTTPS_PROXY` 指向一个不存在的地址、`NO_PROXY` 清掉）：
 * 子进程里起假模型层（http）和一个 https 的小服务，用出站客户端各打一次，另用内置的 fetch 打一次当对照
 * （开关开着时 fetch 走代理、连代理被拒——证明这个子进程里开关真的在起作用）。结果打成一行 JSON 写到标准输出。
 *
 * https 用的证书和私钥是给这个测试编的（CN=127.0.0.1，自签，2020 年起一百年有效），只认回环地址，哪里都不用；
 * 父进程经 `NODE_EXTRA_CA_CERTS` 把证书交给子进程信任。只 import Node 的内建模块和安检模块的出口，
 * 调用一律异步（闸 blocking 扫 apps/api/src 下的非测试文件）。
 */

// 下方两段是上面说的测试自签证书和私钥（公开的测试件，不是任何人的秘密）。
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

const MODELS = JSON.stringify({ data: [{ id: "tls-model", owned_by: "tls-engine" }] });

async function main(): Promise<void> {
  const timers = createRealTimers();
  const fake = await startFakeModelLayer({ backend: "plain-engine", model: "plain-model" });
  const tls = https.createServer({ key: KEY, cert: CERT }, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(MODELS);
  });
  await new Promise<void>((resolve) => tls.listen(0, "127.0.0.1", () => resolve()));
  const tlsPort = (tls.address() as { port: number }).port;
  const attempt = async (url: string): Promise<unknown> =>
    requestJson({ url, method: "GET", timeoutMs: 5_000, timers, maxBytes: 65_536 }).then(
      (reply) => ({ status: reply.status, json: reply.json }),
      (err: unknown) => ({ error: err instanceof Error ? err.message : String(err) }),
    );
  // 对照：同一个子进程里内置的 fetch 打同一个地址——开关开着时它走代理，连代理被拒。
  const control = await fetch(`${fake.url}/v1/models`)
    .then((res) => `fetch ${String(res.status)}`)
    .catch(
      (err: unknown) =>
        `fetch ERR ${err instanceof Error && err.cause instanceof Error ? ((err.cause as NodeJS.ErrnoException).code ?? err.cause.message) : String(err)}`,
    );
  const result = {
    switchOn: process.env.NODE_USE_ENV_PROXY,
    http: await attempt(`${fake.url}/v1/models`),
    https: await attempt(`https://127.0.0.1:${String(tlsPort)}/v1/models`),
    control,
  };
  process.stdout.write(`${JSON.stringify(result)}\n`);
  await new Promise<void>((resolve) => tls.close(() => resolve()));
  await fake.close();
}

void main();
