// Wave 7 Enterprise Pure Objective Ontology & Unified Cybernetics Guardrail E2E (2026-12-12 T-0138):
// 1. /ontology prod redirect (0 ontology requests) & ordinary user AdminRequired (0 ontology requests).
// 2. Real local node:http MCP upstream: /mcp-gateway critical_write + targetObjectTypes -> /agent-topology
//    responseSlaSeconds & inherited SLA dispatch -> /ontology materialization, O2O click-through traversal &
//    /literature?objectUri= penetration -> /stalker subitem derivation (awaiting_child, hop unchanged), auto-wakeup
//    on declare & unaccepted_timeout vs pledge_breach dichotomy -> JSON-RPC -32044 (0 upstream hits) -> /cybernetics
//    two-step approve -> retry allowed (1 upstream hit) + guardrail_allowed audit -> rule mode=deny -32043 &
//    guardrail_denied -> /literature 5x5 phase matrix + nx:// jump -> 430x932 zero horizontal overflow.
import { expect, test } from "@playwright/test";
import { ACCOUNTS } from "./accounts.ts";
import {
  ONTOLOGY_API_RE,
  restoreGuardrailRule,
  startGuardrailMcpUpstream,
  type GuardrailMcpUpstream,
} from "./enterprise-ontology-guardrail-kit.ts";
import {
  setupCriticalMcpAndToken,
  setupTopologyRoleAndDispatchSla,
  verifyOntologyTraversalAndDeepLink,
} from "./enterprise-ontology-guardrail-steps.ts";
import {
  verifyCyberneticsMcpGuardrail,
  verifyLiteraturePhaseAndOntologyJump,
  verifyStalkerNestedAndBreaches,
} from "./enterprise-ontology-guardrail-verify.ts";
import { recordRequests } from "./servers-kit.ts";
import { signIn } from "./sign-in.ts";
import { createTestUser, openActorPage } from "./two-tier-admin-kit.ts";
import { watchForMistakes } from "./watch.ts";
import { createIsolatedProject, mainNav, signInProdMocked } from "./wave3-kit.ts";

const stamp = Date.now().toString(36);
let upstream: GuardrailMcpUpstream;

test.describe.serial("Wave 7 企业纯粹客观本体与控制芯核统一护栏全链路验收（T-0138）", () => {
  test.beforeAll(async () => {
    upstream = await startGuardrailMcpUpstream();
  });

  test.afterAll(async ({ browser, baseURL }) => {
    await restoreGuardrailRule(browser, baseURL);
    await upstream.close();
  });

  test("prod 面访问 /ontology 重定向 /apps 且零本体请求；普通用户展示 AdminRequired 且零越权请求", async ({
    browser,
    page,
    baseURL,
  }) => {
    test.setTimeout(90_000);
    const cleanProd = watchForMistakes(page);
    const prodReqs = recordRequests(page);

    await signInProdMocked(page, ACCOUNTS.main);
    await expect(mainNav(page).getByRole("link", { name: "企业本体", exact: true })).toHaveCount(0);
    await page.goto("/ontology");
    await expect(page).toHaveURL(/\/apps$/, { timeout: 15_000 });
    expect(prodReqs.filter((r) => ONTOLOGY_API_RE.test(r.url))).toEqual([]);
    cleanProd();

    const adminCtx = await browser.newContext(baseURL === undefined ? {} : { baseURL });
    try {
      const adminPage = await adminCtx.newPage();
      await signIn(adminPage, ACCOUNTS.main);
      const tag = `${stamp}-acl-${String(test.info().retry)}`;
      const viewer = await createTestUser(adminPage, `w7_ont_v_${tag}`, `普通本体访客 ${tag}`);
      const opened = await openActorPage(browser, baseURL, viewer);
      try {
        const userReqs = recordRequests(opened.page);
        await expect(
          mainNav(opened.page).getByRole("link", { name: "企业本体", exact: true }),
        ).toHaveCount(0);
        const before = userReqs.length;
        await opened.page.goto("/ontology");
        await expect(opened.page.getByText("需要管理员", { exact: true })).toBeVisible({
          timeout: 15_000,
        });
        expect(userReqs.slice(before).filter((r) => ONTOLOGY_API_RE.test(r.url))).toEqual([]);
        opened.clean();
      } finally {
        await opened.ctx.close();
      }
    } finally {
      await adminCtx.close();
    }
  });

  test("本体物化漫游、Stalker 父子单自动唤醒与违约二分、critical_write 拦截/审批放行/硬阻断、文献馆 5×5 相变与 430×932 适配", async ({
    page,
  }) => {
    test.setTimeout(240_000);
    const clean = watchForMistakes(page);
    await signIn(page, ACCOUNTS.main);

    const tag = `${stamp}-e2e-${String(test.info().retry)}`;
    const project = await createIsolatedProject(page, `w7-ont-${tag}`, `本体护栏实证工程 ${tag}`);
    const portalPut = await page.request.put(`/api/v1/portal/admin/apps/${project.id}`, {
      data: {
        entryMode: "subpath",
        subpath: "",
        externalUrl: "",
        icon: "shield",
        description: "Wave 7 本体护栏实证工程",
        category: "销售与合同",
        published: true,
        sortOrder: 0,
      },
    });
    expect(portalPut.status()).toBe(200);

    const { srvSlug, rpcUrl, rpcHeaders } = await setupCriticalMcpAndToken(
      page,
      project.id,
      tag,
      upstream.mcpUrl,
    );
    const { roleName } = await setupTopologyRoleAndDispatchSla(page, project, tag);
    const projectUri = await verifyOntologyTraversalAndDeepLink(page, project, roleName, srvSlug);
    await verifyStalkerNestedAndBreaches(page, project.id, tag);
    await verifyCyberneticsMcpGuardrail(page, upstream, srvSlug, rpcUrl, rpcHeaders);
    await verifyLiteraturePhaseAndOntologyJump(page, project, projectUri, tag);
    clean();
  });
});
