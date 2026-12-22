import { describe, it, expect, vi, afterEach } from "vitest";
import { readFileSync } from "fs";
import {
  InfracodebaseClient,
  ApiError,
  ApiTimeoutError,
  MAX_API_WAIT_SECONDS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  formatApiError,
} from "./client.js";

/**
 * These tests exercise the one piece of real logic that touches the actual
 * process boundary: the shared request() path (URL + query building, auth
 * headers, body serialization, and the non-2xx -> ApiError translation).
 * `fetch` is the only thing mocked — it is the true boundary.
 */

/** Install a fetch stub that records calls and returns a canned response. */
function stubFetch(response: Response) {
  const fetchMock = vi.fn().mockResolvedValue(response);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/** Read back the (url, init) of the single fetch call. */
function lastCall(fetchMock: ReturnType<typeof vi.fn>) {
  const [url, init] = fetchMock.mock.calls[0];
  return { url: url as string, init: init as RequestInit };
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * The client stamps the package's own version into User-Agent, so the expected
 * header has to be derived rather than written as a literal: publish.yml
 * rewrites package.json's version from the release tag before running these
 * tests, and a hardcoded version fails every release.
 */
const packageVersion = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf-8")
).version as string;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("InfracodebaseClient — request plumbing", () => {
  it("encodes module inventory filters and keeps consumer reads separate", async () => {
    const fetchMock = stubFetch(jsonResponse({data: [], next_cursor: null}));
    const client = new InfracodebaseClient({baseUrl: "https://api.example.com", token: "t"});
    await client.listWorkspaceModules("e", "w", {query: "network.tf & queue", cursor: "opaque/+", limit: 1, status: "updates"});
    const url = new URL(lastCall(fetchMock).url);
    expect(url.pathname).toBe("/enterprises/e/workspaces/w/modules");
    expect(url.searchParams.get("query")).toBe("network.tf & queue");
    expect(url.searchParams.get("cursor")).toBe("opaque/+");
    fetchMock.mockClear();
    fetchMock.mockResolvedValue(jsonResponse({data: []}));
    await client.listModuleConsumers("e", "m");
    expect(lastCall(fetchMock).url).toBe("https://api.example.com/enterprises/e/workspaces/m/module-consumers");
    expect(lastCall(fetchMock).init.method).toBe("GET");
  });
  it("strips a trailing slash from baseUrl when building the URL", async () => {
    const fetchMock = stubFetch(jsonResponse({ data: [] }));
    const client = new InfracodebaseClient({ baseUrl: "https://api.example.com/", token: "t" });

    await client.listEnterprises();

    expect(lastCall(fetchMock).url).toBe("https://api.example.com/enterprises");
  });

  it("sends the bearer token and the JSON + User-Agent headers", async () => {
    const fetchMock = stubFetch(jsonResponse({ data: [] }));
    const client = new InfracodebaseClient({ baseUrl: "https://api.example.com", token: "secret" });

    await client.listEnterprises();

    expect(lastCall(fetchMock).init.headers).toMatchObject({
      Authorization: "Bearer secret",
      "Content-Type": "application/json",
      "User-Agent": `@infracodebase/mcp/${packageVersion}`,
    });
  });

  it("searches every membership page for discovery while returning one page to explicit callers",async()=>{
    const fetchMock=stubFetch(jsonResponse({data:[]}));
    fetchMock.mockImplementation(async(url)=> new URL(String(url)).searchParams.has("cursor") ? jsonResponse({data:["second"],next_cursor:null}):jsonResponse({data:["first"],next_cursor:"opaque"}));
    const client=new InfracodebaseClient({baseUrl:"https://api.example.com",token:"test-token"});
    expect((await client.listEnterprises()).data).toEqual(["first","second"]);
    expect(await client.listEnterprises({limit:1})).toMatchObject({data:["first"],next_cursor:"opaque"});
  });

  it("gets a fresh bearer token for each request", async () => {
    const fetchMock = stubFetch(jsonResponse({ data: [] }));
    fetchMock.mockImplementation(async () => jsonResponse({ data: [] }));
    const getAccessToken = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce("access-1")
      .mockResolvedValueOnce("access-2");
    const client = new InfracodebaseClient({
      baseUrl: "https://api.example.com",
      getAccessToken,
    });

    await client.listEnterprises();
    await client.listEnterprises();

    expect((fetchMock.mock.calls[0][1] as RequestInit).headers).toMatchObject({
      Authorization: "Bearer access-1",
    });
    expect((fetchMock.mock.calls[1][1] as RequestInit).headers).toMatchObject({
      Authorization: "Bearer access-2",
    });
  });

  it("refreshes once and retries when the API rejects a login token", async () => {
    const fetchMock = stubFetch(jsonResponse({ data: [] }));
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ error: "unauthorized" }, 401))
      .mockResolvedValueOnce(jsonResponse({ data: ["ent"] }));
    const getAccessToken = vi
      .fn<(options?: { rejected?: string }) => Promise<string>>()
      .mockResolvedValueOnce("stale-access")
      .mockResolvedValueOnce("fresh-access");
    const client = new InfracodebaseClient({ baseUrl: "https://api.example.com", getAccessToken });

    await expect(client.listEnterprises()).resolves.toEqual({ data: ["ent"] });

    expect(getAccessToken).toHaveBeenLastCalledWith({ rejected: "stale-access" });
    expect((fetchMock.mock.calls[1][1] as RequestInit).headers).toMatchObject({
      Authorization: "Bearer fresh-access",
    });
  });

  it("reports a 401 after the single retry, and never retries a personal access token", async () => {
    const fetchMock = stubFetch(jsonResponse({ error: "unauthorized" }, 401));
    fetchMock.mockImplementation(async () => jsonResponse({ error: "unauthorized" }, 401));
    const oauth = new InfracodebaseClient({
      baseUrl: "https://api.example.com",
      getAccessToken: async () => "access",
    });
    await expect(oauth.listEnterprises()).rejects.toMatchObject({ status: 401 });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fetchMock.mockClear();
    const pat = new InfracodebaseClient({ baseUrl: "https://api.example.com", token: "pat" });
    await expect(pat.listEnterprises()).rejects.toMatchObject({ status: 401 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("omits the body on a GET", async () => {
    const fetchMock = stubFetch(jsonResponse({ data: [] }));
    const client = new InfracodebaseClient({ baseUrl: "https://api.example.com", token: "t" });

    await client.listWorkspaces("ent_1");

    const { init } = lastCall(fetchMock);
    expect(init.method).toBe("GET");
    expect(init.body).toBeUndefined();
  });

  it("JSON-serializes the body on a POST", async () => {
    const fetchMock = stubFetch(jsonResponse({ id: "ws_1" }));
    const client = new InfracodebaseClient({ baseUrl: "https://api.example.com", token: "t" });

    await client.createWorkspace("ent_1", { name: "infra" });

    const { url, init } = lastCall(fetchMock);
    expect(url).toBe("https://api.example.com/enterprises/ent_1/workspaces");
    expect(init.method).toBe("POST");
    expect(init.body).toBe(JSON.stringify({ name: "infra" }));
  });

  it("creates a repository through a connection with a POST to its repos collection", async () => {
    const fetchMock = stubFetch(jsonResponse({ path: "acme/svc", clone_url: "https://x/acme/svc.git" }));
    const client = new InfracodebaseClient({ baseUrl: "https://api.example.com", token: "t" });

    const out = await client.createVcsRepository("ent_1", "conn_1", { name: "svc", visibility: "private" });

    const { url, init } = lastCall(fetchMock);
    expect(url).toBe(
      "https://api.example.com/enterprises/ent_1/integrations/vcs/connections/conn_1/repos"
    );
    expect(init.method).toBe("POST");
    expect(init.body).toBe(JSON.stringify({ name: "svc", visibility: "private" }));
    expect(out.clone_url).toBe("https://x/acme/svc.git");
  });

  it("returns the parsed JSON body on a 2xx", async () => {
    stubFetch(jsonResponse({ data: [{ id: "ent_1" }] }));
    const client = new InfracodebaseClient({ baseUrl: "https://api.example.com", token: "t" });

    const out = await client.listEnterprises();

    expect(out).toEqual({ data: [{ id: "ent_1" }] });
  });

  it("throws an ApiError carrying status, body, and URL on a non-2xx", async () => {
    stubFetch(new Response("forbidden", { status: 403 }));
    const client = new InfracodebaseClient({ baseUrl: "https://api.example.com", token: "t" });

    const err = await client.listWorkspaces("ent_1").catch((e) => e);

    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(403);
    expect(err.body).toBe("forbidden");
    expect(err.path).toBe("/enterprises/ent_1/workspaces?limit=100");
    expect(err.message).toContain("403");
    expect(err.message).toContain(
      "https://api.example.com/enterprises/ent_1/workspaces?limit=100"
    );
  });
});

describe("InfracodebaseClient — query/path building", () => {
  it("builds /workspace-context with repo_url and iac_tool, URL-encoded", async () => {
    const fetchMock = stubFetch(jsonResponse({}));
    const client = new InfracodebaseClient({ baseUrl: "https://api.example.com", token: "t" });

    await client.resolveWorkspaceContext({
      repoUrl: "https://github.com/acme/infra",
      iacTool: "cloud formation",
    });

    expect(lastCall(fetchMock).url).toBe(
      "https://api.example.com/workspace-context?repo_url=https%3A%2F%2Fgithub.com%2Facme%2Finfra&iac_tool=cloud+formation"
    );
  });

  it("builds /workspace-context with workspace_id and no query when nothing is given", async () => {
    const fetchMock = stubFetch(jsonResponse({}));
    fetchMock.mockImplementation(async () => jsonResponse({})); // fresh body per call
    const client = new InfracodebaseClient({ baseUrl: "https://api.example.com", token: "t" });

    await client.resolveWorkspaceContext({ workspaceId: "ws_1" });
    expect(lastCall(fetchMock).url).toBe(
      "https://api.example.com/workspace-context?workspace_id=ws_1"
    );

    fetchMock.mockClear();
    await client.resolveWorkspaceContext({});
    expect(lastCall(fetchMock).url).toBe("https://api.example.com/workspace-context");
  });

  it("builds /build-context with every selector, and sends an empty ruleset_ids to select none", async () => {
    const fetchMock = stubFetch(jsonResponse({}));
    fetchMock.mockImplementation(async () => jsonResponse({}));
    const client = new InfracodebaseClient({ baseUrl: "https://api.example.com", token: "t" });

    await client.getBuildContext({
      repoUrl: "https://github.com/acme/infra",
      enterpriseId: "ent_1",
      rulesetIds: ["rs_a", "rs_b"],
      iacTool: "terraform",
      branch: "feature/x",
    });
    expect(lastCall(fetchMock).url).toBe(
      "https://api.example.com/build-context?repo_url=https%3A%2F%2Fgithub.com%2Facme%2Finfra" +
        "&enterprise_id=ent_1&ruleset_ids=rs_a%2Crs_b&iac_tool=terraform&branch=feature%2Fx"
    );

    // The API reads an empty ruleset_ids as "none selected", which is not the
    // same as omitting it (that leaves selection_required open).
    fetchMock.mockClear();
    await client.getBuildContext({ rulesetIds: [] });
    expect(lastCall(fetchMock).url).toBe("https://api.example.com/build-context?ruleset_ids=");

    fetchMock.mockClear();
    await client.getBuildContext({});
    expect(lastCall(fetchMock).url).toBe("https://api.example.com/build-context");
  });

  it("builds /build-rules with the enterprise and the selected ruleset ids", async () => {
    const fetchMock = stubFetch(jsonResponse({}));
    fetchMock.mockImplementation(async () => jsonResponse({}));
    const client = new InfracodebaseClient({ baseUrl: "https://api.example.com", token: "t" });

    await client.getBuildRules("ent_1", ["rs_a"]);
    expect(lastCall(fetchMock).url).toBe(
      "https://api.example.com/build-rules?enterprise_id=ent_1&ruleset_ids=rs_a"
    );

    fetchMock.mockClear();
    await client.getBuildRules("ent_1", []);
    expect(lastCall(fetchMock).url).toBe(
      "https://api.example.com/build-rules?enterprise_id=ent_1&ruleset_ids="
    );
  });

  it("returns undefined for a no-content decision instead of parsing an empty body", async () => {
    const fetchMock = stubFetch(new Response(null, { status: 204 }));
    const client = new InfracodebaseClient({ baseUrl: "https://api.example.com", token: "t" });

    await expect(
      client.approveComplianceException("ent_1", "ws_1", "rule_1")
    ).resolves.toBeUndefined();
    const { url, init } = lastCall(fetchMock);
    expect(url).toBe(
      "https://api.example.com/enterprises/ent_1/workspaces/ws_1/compliance/exceptions/rule_1/approve"
    );
    expect(init.method).toBe("POST");
  });

  it("sends exception submissions, rejections, and revocations to the exceptions resource", async () => {
    const fetchMock = stubFetch(jsonResponse({}));
    fetchMock.mockImplementation(async (_url, init: RequestInit) =>
      init.method === "POST" && String(_url).endsWith("/exceptions")
        ? jsonResponse({ state: "pending" }, 202)
        : new Response(null, { status: 204 })
    );
    const client = new InfracodebaseClient({ baseUrl: "https://api.example.com", token: "t" });
    const base = "https://api.example.com/enterprises/ent_1/workspaces/ws_1/compliance/exceptions";

    await client.submitComplianceException("ent_1", "ws_1", {
      rule_id: "rule_1",
      type: "not_applicable",
      justification: "Set per subscription.",
    });
    expect(lastCall(fetchMock).url).toBe(base);
    expect(JSON.parse(lastCall(fetchMock).init.body as string)).toEqual({
      rule_id: "rule_1",
      type: "not_applicable",
      justification: "Set per subscription.",
    });

    fetchMock.mockClear();
    await client.rejectComplianceException("ent_1", "ws_1", "rule_1", "Fix it instead.");
    expect(lastCall(fetchMock).url).toBe(`${base}/rule_1/reject`);
    expect(JSON.parse(lastCall(fetchMock).init.body as string)).toEqual({
      reason: "Fix it instead.",
    });

    fetchMock.mockClear();
    await client.revokeComplianceException("ent_1", "ws_1", "rule_1");
    expect(lastCall(fetchMock).url).toBe(`${base}/rule_1`);
    expect(lastCall(fetchMock).init.method).toBe("DELETE");
  });

  it("hits the /latest evaluation when no ref is given, else the ref path", async () => {
    const fetchMock = stubFetch(jsonResponse({}));
    fetchMock.mockImplementation(async () => jsonResponse({})); // fresh body per call
    const client = new InfracodebaseClient({ baseUrl: "https://api.example.com", token: "t" });

    await client.getComplianceEvaluation("ent_1", "ws_1");
    expect(lastCall(fetchMock).url).toMatch(/\/compliance\/evaluations\/latest$/);

    fetchMock.mockClear();
    await client.getComplianceEvaluation("ent_1", "ws_1", "abc123");
    expect(lastCall(fetchMock).url).toMatch(/\/compliance\/evaluations\/abc123$/);
  });

  it("adds a branch query param to /latest, but only when no ref is given", async () => {
    const fetchMock = stubFetch(jsonResponse({}));
    fetchMock.mockImplementation(async () => jsonResponse({}));
    const client = new InfracodebaseClient({ baseUrl: "https://api.example.com", token: "t" });

    await client.getComplianceEvaluation("ent_1", "ws_1", undefined, "feature/x");
    expect(lastCall(fetchMock).url).toBe(
      "https://api.example.com/enterprises/ent_1/workspaces/ws_1/compliance/evaluations/latest?branch=feature%2Fx"
    );

    fetchMock.mockClear();
    await client.getComplianceEvaluation("ent_1", "ws_1", "abc123", "feature/x");
    expect(lastCall(fetchMock).url).toMatch(/\/compliance\/evaluations\/abc123$/);
  });

  it("POSTs the trigger body to the evaluations endpoint", async () => {
    const fetchMock = stubFetch(jsonResponse({ id: "eval_1", status: "running" }));
    const client = new InfracodebaseClient({ baseUrl: "https://api.example.com", token: "t" });

    await client.triggerComplianceEvaluation("ent_1", "ws_1", {
      ruleset_id: "rs_1",
      rule_ids: ["rule_1", "rule_2"],
    });

    const { url, init } = lastCall(fetchMock);
    expect(url).toBe(
      "https://api.example.com/enterprises/ent_1/workspaces/ws_1/compliance/evaluations"
    );
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({
      ruleset_id: "rs_1",
      rule_ids: ["rule_1", "rule_2"],
    });
  });

  it("uses the exception endpoints and accepts their no-content decisions", async () => {
    const fetchMock = stubFetch(jsonResponse({ data: [] }));
    fetchMock.mockImplementationOnce(async () => jsonResponse({ data: [] }));
    fetchMock.mockImplementationOnce(async () => jsonResponse({ state: "pending" }, 202));
    fetchMock.mockImplementationOnce(async () => new Response(null, { status: 204 }));
    fetchMock.mockImplementationOnce(async () => new Response(null, { status: 204 }));
    fetchMock.mockImplementationOnce(async () => new Response(null, { status: 204 }));
    const client = new InfracodebaseClient({ baseUrl: "https://api.example.com", token: "t" });

    await client.listComplianceExceptions("ent_1", "ws_1");
    await client.submitComplianceException("ent_1", "ws_1", {
      rule_id: "rule_1",
      type: "risk_acceptance",
      justification: "The user explicitly accepted this temporary risk.",
    });
    await client.approveComplianceException("ent_1", "ws_1", "rule/1");
    await client.rejectComplianceException("ent_1", "ws_1", "rule/1", "Needs a remediation plan.");
    await client.revokeComplianceException("ent_1", "ws_1", "rule/1");

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "https://api.example.com/enterprises/ent_1/workspaces/ws_1/compliance/exceptions",
      "https://api.example.com/enterprises/ent_1/workspaces/ws_1/compliance/exceptions",
      "https://api.example.com/enterprises/ent_1/workspaces/ws_1/compliance/exceptions/rule%2F1/approve",
      "https://api.example.com/enterprises/ent_1/workspaces/ws_1/compliance/exceptions/rule%2F1/reject",
      "https://api.example.com/enterprises/ent_1/workspaces/ws_1/compliance/exceptions/rule%2F1",
    ]);
    expect((fetchMock.mock.calls[1][1] as RequestInit).body).toBe(
      JSON.stringify({
        rule_id: "rule_1",
        type: "risk_acceptance",
        justification: "The user explicitly accepted this temporary risk.",
      })
    );
    expect((fetchMock.mock.calls[4][1] as RequestInit).method).toBe("DELETE");
  });

  it("requests specific workspace kinds via a comma-separated query param", async () => {
    const fetchMock = stubFetch(jsonResponse({ data: [] }));
    const client = new InfracodebaseClient({ baseUrl: "https://api.example.com", token: "t" });

    await client.listWorkspaces("ent_1", ["STANDARD", "TEMPLATE", "MODULE"]);

    expect(lastCall(fetchMock).url).toBe(
      "https://api.example.com/enterprises/ent_1/workspaces?limit=100&kinds=STANDARD%2CTEMPLATE%2CMODULE"
    );
  });

  it("requests the API's maximum page size when no kinds are given", async () => {
    const fetchMock = stubFetch(jsonResponse({ data: [] }));
    const client = new InfracodebaseClient({ baseUrl: "https://api.example.com", token: "t" });

    await client.listWorkspaces("ent_1");

    expect(lastCall(fetchMock).url).toBe(
      "https://api.example.com/enterprises/ent_1/workspaces?limit=100"
    );
  });

  it("requests a workspace's full ruleset list, including unattached ones", async () => {
    const fetchMock = stubFetch(jsonResponse({ data: [] }));
    const client = new InfracodebaseClient({ baseUrl: "https://api.example.com", token: "t" });

    await client.listWorkspaceRulesets("ent_1", "ws_1");

    expect(lastCall(fetchMock).url).toBe(
      "https://api.example.com/enterprises/ent_1/workspaces/ws_1/rulesets"
    );
  });

  it("encodes the branch on the rulesets list and the workspace context", async () => {
    const fetchMock = stubFetch(jsonResponse({ data: [] }));
    fetchMock.mockImplementation(async () => jsonResponse({ data: [] }));
    const client = new InfracodebaseClient({ baseUrl: "https://api.example.com", token: "t" });

    await client.listWorkspaceRulesets("ent_1", "ws_1", "feature/x");
    expect(lastCall(fetchMock).url).toBe(
      "https://api.example.com/enterprises/ent_1/workspaces/ws_1/rulesets?branch=feature%2Fx"
    );

    fetchMock.mockClear();
    await client.resolveWorkspaceContext({ workspaceId: "ws_1", branch: "feature/x" });
    expect(lastCall(fetchMock).url).toBe(
      "https://api.example.com/workspace-context?workspace_id=ws_1&branch=feature%2Fx"
    );
  });

  it("fetches findings under the ref evaluation, passing status as a query param", async () => {
    const fetchMock = stubFetch(jsonResponse({ findings: [] }));
    fetchMock.mockImplementation(async () => jsonResponse({ findings: [] })); // fresh body per call
    const client = new InfracodebaseClient({ baseUrl: "https://api.example.com", token: "t" });

    // An explicit ref goes straight to that evaluation's findings — no latest lookup.
    await client.listComplianceFindings("ent_1", "ws_1", { ref: "abc", status: "fail" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(lastCall(fetchMock).url).toBe(
      "https://api.example.com/enterprises/ent_1/workspaces/ws_1/compliance/evaluations/abc/findings?status=fail"
    );

    // No status -> bare findings path (still under the ref evaluation).
    fetchMock.mockClear();
    await client.listComplianceFindings("ent_1", "ws_1", { ref: "abc" });
    expect(lastCall(fetchMock).url).toMatch(/\/compliance\/evaluations\/abc\/findings$/);
  });

  it("hits the latest-findings alias in a single request when no ref is given", async () => {
    const fetchMock = stubFetch(jsonResponse({ findings: [] }));
    const client = new InfracodebaseClient({ baseUrl: "https://api.example.com", token: "t" });

    await client.listComplianceFindings("ent_1", "ws_1", { status: "pass" });

    // No client-side id resolution — the server resolves `latest`.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(lastCall(fetchMock).url).toBe(
      "https://api.example.com/enterprises/ent_1/workspaces/ws_1/compliance/evaluations/latest/findings?status=pass"
    );
  });

  it("surfaces the server 404 when the workspace has no evaluation", async () => {
    const fetchMock = stubFetch(jsonResponse({ code: "evaluation_not_found" }, 404));
    const client = new InfracodebaseClient({ baseUrl: "https://api.example.com", token: "t" });

    await expect(client.listComplianceFindings("ent_1", "ws_1")).rejects.toMatchObject({
      status: 404,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(lastCall(fetchMock).url).toMatch(/\/compliance\/evaluations\/latest\/findings$/);
  });

  it("PATCHes the dedicated /resources endpoint with the add/remove body", async () => {
    const fetchMock = stubFetch(jsonResponse({ workspace_id: "ws_1" }));
    const client = new InfracodebaseClient({ baseUrl: "https://api.example.com", token: "t" });

    await client.updateWorkspaceResources("ent_1", "ws_1", {
      add_ruleset_ids: ["rs_1"],
      remove_workflow_ids: ["wf_2"],
    });

    const { url, init } = lastCall(fetchMock);
    expect(url).toBe("https://api.example.com/enterprises/ent_1/workspaces/ws_1/resources");
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body as string)).toEqual({
      add_ruleset_ids: ["rs_1"],
      remove_workflow_ids: ["wf_2"],
    });
  });
});

describe("InfracodebaseClient — verifyToken", () => {
  it("returns the caller's identity from /me", async () => {
    const fetchMock = stubFetch(
      jsonResponse({
        id: "user_1",
        email: "ada@acme.com",
        name: "Ada",
        enterprises: [{ id: "ent_1" }],
      })
    );
    const client = new InfracodebaseClient({ baseUrl: "https://api.example.com", token: "t" });

    expect(await client.verifyToken()).toEqual({
      id: "user_1",
      email: "ada@acme.com",
      name: "Ada",
      enterprises: [{ id: "ent_1" }],
    });
    expect(lastCall(fetchMock).url).toBe("https://api.example.com/me");
  });

  it("falls back to the enterprise list on an instance that predates /me", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("not found", { status: 404 }))
      .mockResolvedValueOnce(jsonResponse({ data: [{ id: "ent_1", name: "Acme" }] }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new InfracodebaseClient({ baseUrl: "https://api.example.com", token: "t" });

    expect(await client.verifyToken()).toEqual({ enterprises: [{ id: "ent_1", name: "Acme" }] });
    expect(fetchMock.mock.calls[1][0]).toBe("https://api.example.com/enterprises");
  });

  it("propagates an ApiError on an invalid token (401)", async () => {
    stubFetch(new Response("unauthorized", { status: 401 }));
    const client = new InfracodebaseClient({ baseUrl: "https://api.example.com", token: "bad" });

    await expect(client.verifyToken()).rejects.toBeInstanceOf(ApiError);
  });
});

/**
 * The API returns a documented error envelope whose `message` is marked safe
 * to surface. The agent should read that sentence, not a URL and a JSON blob.
 */
describe("ApiError — message formatting", () => {
  const envelope = (extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      type: "not_found_error",
      code: "ruleset_not_found",
      message: "Ruleset not found in this enterprise.",
      request_id: "req_1",
      ...extra,
    });

  it("leads with the API's message and code and drops the URL for a JSON error body", () => {
    const text = formatApiError(
      404,
      envelope(),
      "/enterprises/e/rulesets/r",
      "https://api.example.com"
    );

    expect(text).toBe(
      "Ruleset not found in this enterprise. [ruleset_not_found, HTTP 404, request req_1]"
    );
    expect(text).not.toContain("https://");
  });

  it("tells the agent not to retry a workflow start the workspace has no room for", () => {
    const full = formatApiError(
      429,
      envelope({ code: "too_many_workflow_runs", message: "This workspace already has 25 workflow runs in progress." }),
      "/workflow-runs",
      "https://api.example.com"
    );
    expect(full).toContain("Don't retry in a loop");
    expect(full).not.toContain("Rate limited");
  });

  it("names the offending param when the API gives one", () => {
    const text = formatApiError(
      400,
      envelope({ code: "invalid_request", message: "Invalid option", param: "iac_tool" }),
      "/workspace-context",
      "https://api.example.com"
    );

    expect(text).toContain("Invalid option (param: iac_tool)");
  });

  it("adds a token hint on 401 that points at this instance's tokens page", () => {
    const text = formatApiError(
      401,
      envelope({ type: "authentication_error", code: "unauthorized", message: "Invalid token." }),
      "/me",
      "https://infra.acme.com/api/v1"
    );

    expect(text).toContain("INFRACODEBASE_TOKEN");
    expect(text).toContain("https://infra.acme.com/settings/tokens");
  });

  it("directs OAuth users to browser login instead of a PAT on 401", () => {
    const text = formatApiError(
      401,
      envelope({ type: "authentication_error", code: "unauthorized", message: "Invalid token." }),
      "/me",
      "https://infra.acme.com/api/v1",
      "oauth"
    );

    expect(text).toContain("infracodebase login --api-url https://infra.acme.com/api/v1");
    expect(text).not.toContain("INFRACODEBASE_TOKEN");
    expect(text).not.toContain("/settings/tokens");
  });

  it("explains a read-only token on a 403 scope error", () => {
    const text = formatApiError(
      403,
      envelope({
        type: "permission_error",
        code: "insufficient_scope",
        message: "Insufficient scope: requires 'execute'",
      }),
      "/enterprises/e/workspaces",
      "https://api.example.com"
    );

    expect(text).toContain("This token is read-only");
    expect(text).toContain('"Read and write" token');
  });

  it("directs OAuth users to reconnect when their login lacks write access", () => {
    const text = formatApiError(
      403,
      envelope({
        type: "permission_error",
        code: "insufficient_scope",
        message: "Insufficient scope: requires 'execute'",
      }),
      "/enterprises/e/workspaces",
      "https://api.example.com",
      "oauth"
    );

    expect(text).toContain("This login does not include write access");
    expect(text).toContain("infracodebase login");
    expect(text).not.toContain("INFRACODEBASE_TOKEN");
  });

  it("keeps the URL and truncates the body when the response is not JSON", () => {
    const html = "<html>" + "x".repeat(2000);
    const text = formatApiError(502, html, "/enterprises", "https://wrong.example.com/api/v1");

    expect(text).toContain("API request failed: 502 https://wrong.example.com/api/v1/enterprises");
    expect(text.length).toBeLessThan(800);
    expect(text.endsWith("…")).toBe(true);
  });

  it("exposes code and requestId on the error object for callers that branch on them", () => {
    const err = new ApiError(404, envelope(), "/x", "https://api.example.com");

    expect(err.code).toBe("ruleset_not_found");
    expect(err.requestId).toBe("req_1");
    expect(err.status).toBe(404);
  });
});

describe("InfracodebaseClient — request timeout", () => {
  /** A fetch that never answers on its own and rejects the way the real one does when its signal fires. */
  function stubHangingFetch() {
    const fetchMock = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
        })
    );
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("hands every request a timeout signal, and a fast response is unaffected", async () => {
    const fetchMock = stubFetch(jsonResponse({ data: [] }));
    const client = new InfracodebaseClient({ baseUrl: "https://api.example.com", token: "t" });

    await expect(client.listEnterprises()).resolves.toEqual({ data: [] });

    expect(lastCall(fetchMock).init.signal).toBeInstanceOf(AbortSignal);
    expect(lastCall(fetchMock).init.signal!.aborted).toBe(false);
  });

  it("fails with a readable error naming the request when the API does not answer in time", async () => {
    stubHangingFetch();
    const client = new InfracodebaseClient({
      baseUrl: "https://api.example.com",
      token: "t",
      requestTimeoutMs: 20,
    });

    const err = await client.listEnterprises().catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ApiTimeoutError);
    expect((err as Error).message).toContain("did not answer within 20ms");
    expect((err as Error).message).toContain("GET https://api.example.com/enterprises");
    expect(err).toMatchObject({ method: "GET", timeoutMs: 20 });
  });

  it("defaults to 30 seconds and lets one call override it", async () => {
    expect(DEFAULT_REQUEST_TIMEOUT_MS).toBe(30_000);
    const fetchMock = stubHangingFetch();
    const client = new InfracodebaseClient({ baseUrl: "https://api.example.com", token: "t" });

    // Reach into the private request helper to prove the per-call override wins.
    const request = (client as unknown as { request: Function }).request.bind(client);
    const err = await request("GET", "/me", { timeoutMs: 20 }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ApiTimeoutError);
    expect(err).toMatchObject({ timeoutMs: 20 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("lets a request the API holds with wait outlast the normal timeout", async () => {
    // The API answers after 60ms; the client's normal deadline is 20ms.
    const fetchMock = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
          setTimeout(() => resolve(jsonResponse({ lifecycle: "running" })), 60);
        })
    );
    vi.stubGlobal("fetch", fetchMock);
    const client = new InfracodebaseClient({
      baseUrl: "https://api.example.com",
      token: "t",
      requestTimeoutMs: 20,
    });

    await expect(client.getWorkflowRun("e", "w", "r", 1)).resolves.toEqual({ lifecycle: "running" });
    // Without wait the same slow answer still times out.
    await expect(client.getWorkflowRun("e", "w", "r")).rejects.toBeInstanceOf(ApiTimeoutError);
  });

  it("passes the full maximum wait through to the API", async () => {
    const fetchMock = stubFetch(jsonResponse({ status: "running" }));
    const client = new InfracodebaseClient({ baseUrl: "https://api.example.com", token: "t" });

    await client.getComplianceEvaluation("e", "w", "ev", undefined, { seconds: 120 });

    expect(lastCall(fetchMock).url).toContain("?wait=" + MAX_API_WAIT_SECONDS);
  });

  it("gives the 401 refresh retry its own deadline", async () => {
    const fetchMock = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
          if (fetchMock.mock.calls.length === 1) {
            resolve(jsonResponse({ error: "unauthorized" }, 401));
          }
          // The retry hangs, so it must time out on its own signal.
        })
    );
    vi.stubGlobal("fetch", fetchMock);
    const client = new InfracodebaseClient({
      baseUrl: "https://api.example.com",
      getAccessToken: async () => "access",
      requestTimeoutMs: 20,
    });

    const err = await client.listEnterprises().catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ApiTimeoutError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const signals = fetchMock.mock.calls.map((c) => (c[1] as RequestInit).signal);
    expect(signals[0]).not.toBe(signals[1]);
  });
});
