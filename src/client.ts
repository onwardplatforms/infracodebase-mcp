/**
 * REST API client for infracodebase
 *
 * Calls the public /api/v1 endpoints with authentication.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { AccessTokenProvider } from "./oauth.js";
import { noteChangeSent } from "./sign-in.js";
import { apiRouteTemplate, observeApi } from "./telemetry.js";
import { VERSION } from "./version.js";

const agentSession=new AsyncLocalStorage<string|undefined>();
export function withAgentSession<T>(meta:unknown,run:()=>T){
  const value=meta && typeof meta==="object" && "agent_session_id" in meta?meta.agent_session_id:undefined;
  return agentSession.run(typeof value==="string"&&/^[a-zA-Z0-9._:-]{1,128}$/.test(value)?value:undefined,run);
}
export const activeToolName = new AsyncLocalStorage<string>();

export interface ClientConfig {
  baseUrl: string;
  token?: string;
  getAccessToken?: AccessTokenProvider;
  authKind?: "oauth" | "legacy_token";
  /**
   * How long one API request may take before it is abandoned, in
   * milliseconds. Defaults to {@link DEFAULT_REQUEST_TIMEOUT_MS}. Without a
   * bound, a stalled connection holds the tool call open until the MCP client
   * gives up on it, which can be hours.
   */
  requestTimeoutMs?: number;
}

/** The default bound on a single API request. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** The longest `wait` the API holds a request for. */
export const MAX_API_WAIT_SECONDS = 30;
/** After a held request's wait ends the API still rechecks access and reads; allow for it. */
const WAIT_ANSWER_MARGIN_MS = 15_000;

/** Shape of GET /me. Older self-hosted instances may lack the endpoint. */
export interface Identity {
  id?: string;
  email?: string;
  name?: string | null;
  enterprises: Array<{ id?: string; name?: string; slug?: string }>;
}

/**
 * The most workspaces one list call can return (the API's maximum page size).
 * A page this full may be truncated, since the API has no cursor to continue.
 */
export const WORKSPACE_PAGE_LIMIT = 100;

export interface ModuleInventoryOptions {
  limit?: number;
  cursor?: string;
  status?: "all" | "updates" | "current" | "unassessed";
  query?: string;
}

/** Shape of POST .../integrations/vcs/connections/{id}/repos. */
export interface CreatedVcsRepository {
  provider: string;
  /** Full provider path; pass it verbatim as repo_path when linking. */
  path: string;
  name: string;
  default_branch: string;
  visibility: string;
  web_url: string;
  /** What to `git remote add origin`. */
  clone_url: string;
}

export class InfracodebaseClient {
  private baseUrl: string;
  private getAccessToken: AccessTokenProvider;
  private authKind: "oauth" | "legacy_token";
  private requestTimeoutMs: number;

  constructor(config: ClientConfig) {
    this.baseUrl = config.baseUrl.replace(/\/$/, ""); // Remove trailing slash
    if (!config.getAccessToken && !config.token) {
      throw new Error("An InfraCodebase access-token provider is required.");
    }
    this.getAccessToken = config.getAccessToken ?? (async () => config.token as string);
    this.authKind = config.authKind ?? (config.token ? "legacy_token" : "oauth");
    this.requestTimeoutMs = config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  /**
   * Make an authenticated API request
   */
  private async request<T>(
    method: string,
    path: string,
    options?: {
      body?: unknown;
      headers?: Record<string,string>;
      capture?: (response:Response)=>void;
      /** The endpoint answers 204 with no body (approve, reject, revoke). */
      noContent?: boolean;
      signal?:AbortSignal;
      /** Override the client's request timeout for this one call. */
      timeoutMs?: number;
    }
  ): Promise<T> {
    const traceHeaders: Record<string, string> = {};
    return observeApi(method, path, traceHeaders, async (recordStatus) => {
      const url = `${this.baseUrl}${path}`;
      // A request that asks the API to hold it (`wait`) gets at least that long plus
      // time to answer, so the client never gives up just before the server replies.
      const held = Number(new URL(url).searchParams.get("wait")) || 0;
      const timeoutMs =
        options?.timeoutMs ??
        (held ? Math.max(this.requestTimeoutMs, held * 1000 + WAIT_ANSWER_MARGIN_MS) : this.requestTimeoutMs);
      // Each attempt gets its own deadline, so the 401 retry below is not
      // charged for the time the first attempt spent.
      const send = async (token: string) => {
        // Until the API refuses it, a change may have been made: a timeout or a
        // 5xx leaves that unknown.
        let refused = method === "GET";
        try {
          const response = await fetch(url, {
            method,
            headers: {
              ...traceHeaders,
              ...(agentSession.getStore()&&{"X-Infracodebase-Agent-Session":agentSession.getStore()!}),
              ...options?.headers,
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
              "X-Infracodebase-Client": `mcp/${VERSION}`,
              "User-Agent": `@infracodebase/mcp/${VERSION}`,
            },
            body: options?.body ? JSON.stringify(options.body) : undefined,
            signal: options?.signal?AbortSignal.any([options.signal,AbortSignal.timeout(timeoutMs)]):AbortSignal.timeout(timeoutMs),
          });
          refused ||= response.status >= 400 && response.status < 500;
          return response;
        } catch (err) {
          if (isTimeout(err)) throw new ApiTimeoutError(method, url, timeoutMs);
          if (err instanceof TypeError && err.message === "fetch failed") {
            const tool = activeToolName.getStore() ?? "MCP client";
            const cause = err.cause;
            const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
            const detail = typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? ` (${code})` : "";
            throw new TypeError(
              `${tool} could not complete the API request ${method} ${apiRouteTemplate(path)}${detail}.`,
              { cause }
            );
          }
          throw err;
        } finally {
          if (!refused) noteChangeSent();
        }
      };

      const token = await this.getAccessToken();
      let response = await send(token);
      // A login token can be refused before its saved expiry, for example when
      // this computer's clock runs behind. Refresh once before surfacing an
      // authentication failure; a personal access token is never retried.
      if (response.status === 401 && this.authKind === "oauth") {
        response = await send(await this.getAccessToken({ rejected: token }));
      }

      recordStatus(response.status);
      if (!response.ok) {
        const errorText = await response.text();
        throw new ApiError(response.status, errorText, path, this.baseUrl, this.authKind);
      }

      options?.capture?.(response);
      if (options?.noContent || response.status === 204) return undefined as T;
      return (await response.json()) as T;
    });
  }

  // ---------------------------------------------------------------------------
  // Identity
  // ---------------------------------------------------------------------------

  async getManifest() {
    return this.request<unknown>("GET", "/mcp/manifest", {timeoutMs:5000});
  }

  async callManifestResource(method: string, path: string, headers: Record<string,string>, body?: Record<string, unknown>): Promise<{
    data: Record<string,unknown> | undefined; etag:string | null; status:number; readLink?:string; pageReduced:boolean
  }> {
    let etag: string | null = null;
    let status = 0;
    let readLink: string | undefined;
    let pageReduced = false;
    const data = await this.request<Record<string,unknown> | undefined>(method, path, {
      headers, body,
      capture: (response) => {
        etag = response.headers.get("etag");
        status = response.status;
        pageReduced = response.headers.get("X-Infracodebase-Page-Reduced") === "true";
        if (method === "GET" && response.headers.get("Content-Type")?.split(";")[0] === "application/vnd.infracodebase.mcp-result+json")
          {
          const source = new URL(this.baseUrl + path);
          if (source.searchParams.get("detail") === "concise") source.searchParams.set("detail","full");
          readLink = source.href;
        }
      }
    });
    return { data, etag, status, readLink, pageReduced };
  }

  async getMe() {
    return this.request<Identity>("GET", "/me");
  }

  /**
   * Verify the token works and learn who it belongs to, so the startup log can
   * say "connected as ada@acme.com (2 enterprises)" instead of just "Ready".
   * Falls back to the enterprise list on instances that predate /me. Throws
   * ApiError (401/403/...) on an invalid or expired token.
   */
  async verifyToken(): Promise<Identity> {
    try {
      return await this.getMe();
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.status === 501)) {
        const res = await this.listEnterprises();
        return { enterprises: (res.data as Identity["enterprises"]) ?? [] };
      }
      throw err;
    }
  }

  // ---------------------------------------------------------------------------
  // Workspace operations
  // ---------------------------------------------------------------------------

  /**
   * Resolve full workspace context (identity, rulesets, guidelines,
   * compliance, modules) from a repo_url or workspace_id — exactly one is
   * required. Server-side resolution: no enterprise ID needed upfront, no
   * client-side enumerate-and-match. Response `status` is one of `linked`,
   * `unlinked`, `no_access`, or `ambiguous`.
   */
  async resolveWorkspaceContext(params: {
    repoUrl?: string;
    workspaceId?: string;
    iacTool?: string;
    /** Scope rulesets and the latest evaluation to this branch's last completed check. */
    branch?: string;
  }) {
    const query = new URLSearchParams();
    if (params.repoUrl) query.set("repo_url", params.repoUrl);
    if (params.workspaceId) query.set("workspace_id", params.workspaceId);
    if (params.iacTool) query.set("iac_tool", params.iacTool);
    if (params.branch) query.set("branch", params.branch);
    const qs = query.toString();

    return this.request<unknown>("GET", `/workspace-context${qs ? `?${qs}` : ""}`);
  }

  /**
   * Drafting context that does not require a linked workspace. With a repo
   * that no workspace governs (or with no selector at all) it answers with the
   * enterprise's required rulesets, coding guidelines, and module catalog, plus
   * `can_generate`, `selection_required`, and `available_rulesets` for the
   * optional rulesets the agent may add. `rulesetIds` resolves that selection
   * (an empty array selects none). Older self-hosted servers answer 404.
   */
  async getBuildContext(params: {
    repoUrl?: string;
    workspaceId?: string;
    enterpriseId?: string;
    rulesetIds?: string[];
    iacTool?: string;
    branch?: string;
  }) {
    const query = new URLSearchParams();
    if (params.repoUrl) query.set("repo_url", params.repoUrl);
    if (params.workspaceId) query.set("workspace_id", params.workspaceId);
    if (params.enterpriseId) query.set("enterprise_id", params.enterpriseId);
    if (params.rulesetIds) query.set("ruleset_ids", params.rulesetIds.join(","));
    if (params.iacTool) query.set("iac_tool", params.iacTool);
    if (params.branch) query.set("branch", params.branch);
    const qs = query.toString();
    return this.request<unknown>("GET", `/build-context${qs ? `?${qs}` : ""}`);
  }

  /**
   * The rules of selected optional rulesets in an enterprise, without
   * reloading the rest of the drafting context. Required rulesets are already
   * in the build context, so only the selected ones come back, plus the
   * `setup` ids (required and selected) to carry into setup_workspace.
   */
  async getBuildRules(enterpriseId: string, rulesetIds: string[]) {
    const query = new URLSearchParams({ enterprise_id: enterpriseId });
    query.set("ruleset_ids", rulesetIds.join(","));
    return this.request<unknown>("GET", `/build-rules?${query.toString()}`);
  }

  async listEnterprises(options?:{limit?:number;cursor?:string}) {
    type Page={data:unknown[];next_cursor?:string|null;has_more?:boolean};
    const read=(cursor?:string)=>{
      const query=new URLSearchParams();
      if(options?.limit!==undefined)query.set("limit",String(options.limit));
      if(cursor)query.set("cursor",cursor);
      return this.request<Page>("GET","/enterprises"+(query.size?"?"+query:""));
    };
    const first=await read(options?.cursor);
    // A tool call asks for one page. Discovery and enterprise selection must
    // search the entire membership set, even when the desired name is on page two.
    if(options || !first.next_cursor)return first;
    const data=[...first.data],seen=new Set<string>();
    let cursor=first.next_cursor;
    while(cursor){
      if(seen.has(cursor))throw new Error("The enterprise list returned a repeated cursor.");
      seen.add(cursor);
      const page=await read(cursor);
      data.push(...page.data);
      cursor=page.next_cursor??"";
    }
    return {data};
  }

  /** Older instances omit next_cursor. */
  /** Accessible resources ranked by name match (GET /me/search). */
  async searchResources(params: { q: string; types?: string; limit?: number; enterpriseId?: string }) {
    const query = new URLSearchParams({ q: params.q });
    if (params.types) query.set("types", params.types);
    if (params.limit) query.set("limit", String(params.limit));
    if (params.enterpriseId) query.set("enterprise_id", params.enterpriseId);
    return this.request<Record<string, unknown>>("GET", "/me/search?" + query);
  }

  async listWorkspaces(
    enterpriseId: string,
    kinds?: string[],
    options?: { limit?: number; slug?: string; cursor?: string; archived?:boolean }
  ) {
    const query = new URLSearchParams({ limit: String(options?.limit ?? WORKSPACE_PAGE_LIMIT) });
    if (kinds?.length) query.set("kinds", kinds.join(","));
    if (options?.slug) query.set("slug", options.slug);
    if (options?.cursor) query.set("cursor", options.cursor);
    if(options?.archived)query.set("archived","true");
    const result=await this.request<{ data: Array<unknown>; next_cursor?: string | null; archived?:boolean }>(
      "GET",
      `/enterprises/${enterpriseId}/workspaces?${query}`
    );
    if(options?.archived && result.archived!==true)throw new Error("This instance does not support listing archived workspaces.");
    return result;
  }

  /** One workspace: identity and linked repo. 404 when it is not in this enterprise; getWorkspaceRepo falls back to a scan on that. */
  async getWorkspace(enterpriseId: string, workspaceId: string) {
    return this.request<unknown>("GET", `/enterprises/${enterpriseId}/workspaces/${workspaceId}`);
  }

  async createWorkspace(enterpriseId: string, body: unknown, requestId?:string) {
    return this.request<unknown>("POST", `/enterprises/${enterpriseId}/workspaces`, {
      body,
      ...(requestId && {headers:{"Idempotency-Key":requestId}}),
    });
  }

  // ---------------------------------------------------------------------------
  // Ruleset operations
  // ---------------------------------------------------------------------------

  async getRulesetDetails(enterpriseId: string, rulesetId: string) {
    const {data,etag} = await this.callManifestResource("GET", `/enterprises/${encodeURIComponent(enterpriseId)}/rulesets/${encodeURIComponent(rulesetId)}`, {});
    return etag ? {...data,etag} : data;
  }

  /**
   * List every ruleset relevant to a workspace — enterprise rulesets
   * (required and optional, including optional ones the workspace hasn't
   * opted into), workspace-owned, and the caller's personal rulesets. Each
   * row carries `workspace_setting` (the workspace's stored opinion, or
   * null if it's never opted in/out) and `effective_enabled` (the computed
   * active state). Use this to find a ruleset that exists in the enterprise
   * catalog but isn't currently active for this workspace.
   *
   * With `branch`, rows carry `evaluated_on_branch` from that branch's latest
   * visible check and the response adds a `branch` block naming the evaluation.
   */
  async listWorkspaceRulesets(enterpriseId: string, workspaceId: string, branch?: string, page?:{cursor?:string;limit?:number;tag?:string}) {
    const query=new URLSearchParams();
    if(branch)query.set("branch",branch);
    if(page?.cursor)query.set("cursor",page.cursor);
    if(page?.limit)query.set("limit",String(page.limit));
    if(page?.tag)query.set("tag",page.tag);
    return this.request<{data:unknown[]; branch?:unknown; next_cursor?:string|null}>("GET",
      `/enterprises/${encodeURIComponent(enterpriseId)}/workspaces/${encodeURIComponent(workspaceId)}/rulesets`+(query.size?"?"+query:""));

  }

  // ---------------------------------------------------------------------------
  // Compliance operations
  // ---------------------------------------------------------------------------

  /**
   * `branch` only applies when `ref` is omitted — it scopes "latest" to a
   * branch (server falls back to the workspace's default branch, then to
   * the most recent completed evaluation on any branch).
   */
  async getComplianceEvaluation(
    enterpriseId: string,
    workspaceId: string,
    ref?: string,
    branch?: string,
    wait?:{seconds:number;signal?:AbortSignal}
  ) {
    const seconds=wait&&Math.min(MAX_API_WAIT_SECONDS,Math.max(0,wait.seconds));
    const path = ref
      ? `/enterprises/${enterpriseId}/workspaces/${workspaceId}/compliance/evaluations/${encodeURIComponent(ref)}`+(seconds?`?wait=${seconds}`:"")
      : `/enterprises/${enterpriseId}/workspaces/${workspaceId}/compliance/evaluations/latest` +
        (branch ? `?branch=${encodeURIComponent(branch)}` : "");

    return this.request<unknown>("GET", path, {signal:wait?.signal});
  }

  /**
   * Trigger a compliance evaluation. With no scoping params, runs a full
   * evaluation. Pass `ruleset_id`, `rule_id`, or `rule_ids` to scope the run
   * to just those rules — other rules' findings carry forward from the
   * rollforward baseline unchanged. Fire-and-forget on the server: returns
   * the queued/running evaluation summary immediately. Check status later via
   * getComplianceEvaluation — don't tight-loop it.
   */
  async triggerComplianceEvaluation(
    enterpriseId: string,
    workspaceId: string,
    body: {
      request_id?: string;
      expected_commit_sha?: string;
      ref?: string;
      ruleset_id?: string;
      rule_id?: string;
      rule_ids?: string[];
    }
  ) {
    const { request_id, ...payload } = body;
    return this.request<unknown>(
      "POST",
      `/enterprises/${enterpriseId}/workspaces/${workspaceId}/compliance/evaluations`,
      { body: payload, headers: request_id ? {"Idempotency-Key": request_id} : undefined }
    );
  }

  async listComplianceFindings(
    enterpriseId: string,
    workspaceId: string,
    params?: { ref?: string; status?: string; ruleset_id?: string }
  ) {
    // Findings are nested under an evaluation. A ref (evaluation id or commit
    // SHA) targets that evaluation; with no ref we hit the `latest` alias,
    // which the API resolves to the latest completed evaluation server-side —
    // one request either way, no client-side id resolution.
    const evalRef = params?.ref ? encodeURIComponent(params.ref) : "latest";
    const query = new URLSearchParams();
    if (params?.status) query.set("status", params.status);
    if (params?.ruleset_id) query.set("ruleset_id", params.ruleset_id);
    const qs = query.toString();
    const path =
      `/enterprises/${enterpriseId}/workspaces/${workspaceId}/compliance/evaluations/${evalRef}/findings` +
      (qs ? `?${qs}` : "");

    return this.request<unknown>("GET", path);
  }

  /** Active exceptions and open requests for a workspace. */
  async listComplianceExceptions(enterpriseId:string,workspaceId:string,page?:{limit?:number;cursor?:string}) {
    const query=new URLSearchParams();
    if(page?.limit)query.set("limit",String(page.limit));
    if(page?.cursor)query.set("cursor",page.cursor);
    const suffix=query.size?"?"+query:"";
    return this.request<{data:unknown[];has_more?:boolean;next_cursor?:string|null}>("GET",
      `/enterprises/${enterpriseId}/workspaces/${workspaceId}/compliance/exceptions`+suffix);
  }

  /**
   * Request an exception (the default), or grant one with mode "grant". The
   * server refuses a grant from anyone without compliance approve permission
   * rather than downgrading it to a request.
   */
  async submitComplianceException(
    enterpriseId: string,
    workspaceId: string,
    body: {
      request_id?:string;
      rule_id: string;
      type: "risk_acceptance" | "not_applicable";
      justification: string;
      expires_in_days?: number;
      evaluation_id?: string;
      branch?: string;
      mode?: "request" | "grant";
    }
  ) {
    const {request_id,...payload}=body;
    return this.request<{
      rule_id: string;
      rule_title: string;
      state: "active" | "pending";
      request_number: number | null;
    }>("POST", `/enterprises/${enterpriseId}/workspaces/${workspaceId}/compliance/exceptions`, {
      body:payload,
      ...(request_id && {headers:{"Idempotency-Key":request_id}}),
    });
  }

  async approveComplianceException(enterpriseId: string, workspaceId: string, ruleId: string) {
    await this.request<void>(
      "POST",
      `/enterprises/${enterpriseId}/workspaces/${workspaceId}/compliance/exceptions/${encodeURIComponent(ruleId)}/approve`,
      { noContent: true }
    );
  }

  async rejectComplianceException(
    enterpriseId: string,
    workspaceId: string,
    ruleId: string,
    reason: string
  ) {
    await this.request<void>(
      "POST",
      `/enterprises/${enterpriseId}/workspaces/${workspaceId}/compliance/exceptions/${encodeURIComponent(ruleId)}/reject`,
      { body: { reason }, noContent: true }
    );
  }

  async revokeComplianceException(enterpriseId: string, workspaceId: string, ruleId: string) {
    await this.request<void>(
      "DELETE",
      `/enterprises/${enterpriseId}/workspaces/${workspaceId}/compliance/exceptions/${encodeURIComponent(ruleId)}`,
      { noContent: true }
    );
  }

  async getComplianceEvalSpec(enterpriseId: string, workspaceId: string) {
    return this.request<unknown>(
      "GET",
      `/enterprises/${enterpriseId}/workspaces/${workspaceId}/compliance/eval-spec`
    );
  }

  // ---------------------------------------------------------------------------
  // Enterprise resources
  // ---------------------------------------------------------------------------

  async listEnterpriseResources(enterpriseId: string) {
    return this.request<unknown>("GET", `/enterprises/${enterpriseId}/resources`);
  }

  async listModules(enterpriseId: string, options: { limit?:number; cursor?:string; module_id?:string } = {}) {
    const query=new URLSearchParams();
    for(const [key,value] of Object.entries(options)) if(value!==undefined) query.set(key,String(value));
    const suffix=query.size?"?"+query:"";
    return this.request<unknown>("GET", `/enterprises/${enterpriseId}/modules`+suffix);
  }

  async listWorkspaceModules(
    enterpriseId: string,
    workspaceId: string,
    options: ModuleInventoryOptions = {},
  ) {
    return this.readModuleInventory(enterpriseId, workspaceId, "modules", options);
  }

  async listModuleConsumers(
    enterpriseId: string,
    moduleId: string,
    options: ModuleInventoryOptions = {},
  ) {
    return this.readModuleInventory(enterpriseId, moduleId, "module-consumers", options);
  }

  private readModuleInventory(
    enterpriseId: string,
    workspaceId: string,
    resource: "modules" | "module-consumers",
    options: ModuleInventoryOptions,
  ) {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(options)) {
      if (value !== undefined) query.set(key, String(value));
    }
    return this.request<unknown>(
      "GET",
      `/enterprises/${encodeURIComponent(enterpriseId)}/workspaces/${encodeURIComponent(workspaceId)}/${resource}${query.size ? `?${query}` : ""}`,
    );
  }

  // ---------------------------------------------------------------------------
  // Version-control operations
  // ---------------------------------------------------------------------------

  /** Every connected source (GitHub orgs, GitLab connections, …), each
   *  addressable by connection id. Optional provider key filters the list. */
  async listVcsConnections(enterpriseId: string, provider?: string, page?:{cursor?:string;limit?:number}) {
    const params=new URLSearchParams();
    if(provider)params.set("provider",provider);
    if(page?.cursor)params.set("cursor",page.cursor);
    if(page?.limit)params.set("limit",String(page.limit));
    const query=params.size?"?"+params.toString():"";
    return this.request<unknown>(
      "GET",
      `/enterprises/${enterpriseId}/integrations/vcs/connections${query}`
    );
  }

  /** Repositories a connection can reach — identical shape for every provider.
   *  Each repo carries its full provider `path` (GitLab subgroups included). */
  async listVcsRepos(enterpriseId: string, connectionId: string, search?: string, page?:{cursor?:string;limit?:number}) {
    const params=new URLSearchParams();
    if(search)params.set("search",search);
    if(page?.cursor)params.set("cursor",page.cursor);
    if(page?.limit)params.set("limit",String(page.limit));
    const query=params.size?"?"+params.toString():"";
    const path =
      `/enterprises/${enterpriseId}/integrations/vcs/connections/${connectionId}/repos` + query;

    return this.request<unknown>("GET", path);
  }

  /** Create a repository on a connection's provider as the signed-in person
   *  (their own connected account, never the enterprise connection). The
   *  server refuses providers without a personal connect flow. */
  async createVcsRepository(
    enterpriseId: string,
    connectionId: string,
    body: { name: string; description?: string; visibility?: string; project?: string }
  ) {
    return this.request<CreatedVcsRepository>(
      "POST",
      `/enterprises/${enterpriseId}/integrations/vcs/connections/${connectionId}/repos`,
      { body }
    );
  }

  // ---------------------------------------------------------------------------
  // Repository operations
  // ---------------------------------------------------------------------------

  async linkWorkspaceToRepo(
    enterpriseId: string,
    workspaceId: string,
    params: {
      connection_id: string;
      path: string;
      branch: string;
      etag?: string;
    }
  ) {
    const { etag, ...body } = params;
    return this.request<unknown>(
      "PUT",
      `/enterprises/${enterpriseId}/workspaces/${workspaceId}/repository`,
      {
        body,
        ...(etag && { headers: { "If-Match": etag } }),
      }
    );
  }

  // ---------------------------------------------------------------------------
  // Workspace updates
  // ---------------------------------------------------------------------------

  async updateWorkspaceResources(
    enterpriseId: string,
    workspaceId: string,
    updates: {
      add_ruleset_ids?: string[];
      remove_ruleset_ids?: string[];
      add_mcp_server_ids?: string[];
      remove_mcp_server_ids?: string[];
      add_workflow_ids?: string[];
      remove_workflow_ids?: string[];
    }
  ) {
    return this.request<unknown>(
      "PATCH",
      `/enterprises/${enterpriseId}/workspaces/${workspaceId}/resources`,
      {
        body: updates,
      }
    );
  }

  // ---------------------------------------------------------------------------
  // Workflows
  // ---------------------------------------------------------------------------

  /** Published workflows this workspace can start, with their inputs and steps. */
  async listWorkflows(enterpriseId: string, workspaceId: string, page?:{cursor?:string;limit?:number}) {
    const query=new URLSearchParams();
    if(page?.cursor)query.set("cursor",page.cursor);
    if(page?.limit)query.set("limit",String(page.limit));
    return this.request<{ can_run: boolean; data: Array<Record<string, unknown>>;next_cursor?:string|null;has_more?:boolean }>(
      "GET",
      `/enterprises/${enterpriseId}/workspaces/${workspaceId}/work/workflows${query.size?"?"+query:""}`
    );
  }

  /**
   * Start a published workflow. Retrying with the same `clientId` and inputs
   * returns the original run; different inputs under the same ID are a 409.
   */
  async startWorkflowRun(
    enterpriseId: string,
    workspaceId: string,
    body: {
      client_id: string;
      run: {
        slug: string;
        inputs: Record<string, unknown>;
        external_reference?: Record<string, string>;
      };
    }
  ) {
    return this.request<{
      conversation_id: string | null;
      workflow_run: Record<string, unknown>;
      warnings: string[];
    }>("POST", `/enterprises/${enterpriseId}/workspaces/${workspaceId}/work/workflow-runs`, {
      body,headers:{"Idempotency-Key":body.client_id},
    });
  }

  /**
   * Start a finished run again as its next attempt, with the same inputs and
   * reference. Retrying with the same `clientId` returns the attempt it
   * started; a run already re-run, or still going, is a 409.
   */
  async rerunWorkflowRun(
    enterpriseId: string,
    workspaceId: string,
    runId: string,
    body: { client_id: string; note?: string }
  ) {
    return this.request<{
      conversation_id: string | null;
      workflow_run: Record<string, unknown>;
      warnings: string[];
    }>(
      "POST",
      `/enterprises/${enterpriseId}/workspaces/${workspaceId}/work/workflow-runs/${encodeURIComponent(runId)}/rerun`,
      { body,headers:{"Idempotency-Key":body.client_id} }
    );
  }

  async getWorkflowRun(enterpriseId: string, workspaceId: string, runId: string, wait?:number) {
    return this.request<Record<string, unknown>>(
      "GET",
      `/enterprises/${enterpriseId}/workspaces/${workspaceId}/work/workflow-runs/${encodeURIComponent(runId)}${wait===undefined?"":"?wait="+wait}`
    );
  }
}

// -----------------------------------------------------------------------------
// Errors
// -----------------------------------------------------------------------------

/** fetch rejects with the signal's reason, a DOMException named TimeoutError. */
function isTimeout(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    ((err as { name?: string }).name === "TimeoutError" ||
      (err as { name?: string }).name === "AbortError")
  );
}

/**
 * The API did not answer in time. Carries the request so the message says
 * which call stalled, and the bound so the fix (a slow instance, a proxy that
 * holds connections, or a timeout set too low) is obvious.
 */
export class ApiTimeoutError extends Error {
  constructor(
    public method: string,
    public url: string,
    public timeoutMs: number
  ) {
    super(
      `The API did not answer within ${formatDuration(timeoutMs)}: ${method} ${url}. ` +
        "The instance may be down or slow; check the API URL and try again."
    );
    this.name = "ApiTimeoutError";
  }
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const s = ms / 1000;
  return `${Number.isInteger(s) ? s : s.toFixed(1)}s`;
}

/** The documented v1 error envelope (lib/api/v1/primitives.ts ErrorResponse). */
export interface ApiErrorBody extends Record<string, unknown> {
  type?: string;
  code?: string;
  message?: string;
  param?: string;
  request_id?: string;
}

const MAX_RAW_BODY = 600;

function parseErrorBody(body: string): ApiErrorBody | null {
  try {
    const parsed = JSON.parse(body) as unknown;
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof (parsed as ApiErrorBody).message === "string"
    ) {
      return parsed as ApiErrorBody;
    }
  } catch {
    // Not JSON: a proxy page, an HTML 404 from a wrong API URL, or plain text.
  }
  return null;
}

function instanceOrigin(baseUrl: string): string {
  try {
    return new URL(baseUrl).origin;
  } catch {
    return "https://infracodebase.com";
  }
}

function hintFor(
  status: number,
  body: ApiErrorBody,
  baseUrl: string,
  authKind: "oauth" | "legacy_token"
): string | null {
  const origin = instanceOrigin(baseUrl);
  if (status === 403 && body.code === "approval_requires_person") {
    const remedy = body.remedy;
    if (remedy && typeof remedy === "object" && "kind" in remedy &&
        remedy.kind === "approve_in_product" && "action_url" in remedy &&
        typeof remedy.action_url === "string" && URL.canParse(remedy.action_url)) {
      const url = new URL(remedy.action_url);
      if (["https:", "http:"].includes(url.protocol)) return "Review the proposal at " + url.href;
    }
  }
  if (status === 401) {
    return authKind === "oauth"
      ? `Your login is no longer valid. Run \`infracodebase login --api-url ${baseUrl}\` to reconnect.`
      : `The token was rejected. Check INFRACODEBASE_TOKEN in the MCP client config, or create a new token at ${origin}/settings/tokens.`;
  }
  if (status === 403 && /requires 'execute'/i.test(body.message ?? "")) {
    return authKind === "oauth"
      ? `This login does not include write access. Run \`infracodebase login --api-url ${baseUrl}\` again to reconnect.`
      : `This token is read-only. Creating or linking workspaces and attaching rulesets need a "Read and write" token from ${origin}/settings/tokens; ask the user to create one and update INFRACODEBASE_TOKEN.`;
  }
  if (body.code === "too_many_workflow_runs")
    return "Don't retry in a loop. Tell the user the workspace is at its limit of workflow runs in progress, and start this once some finish or are cancelled.";
  if (status === 429) return "Rate limited. Wait before retrying.";
  if (status >= 500) {
    return (
      "The server failed before answering. Quote the request_id to support. If this call created " +
      "something (a repository, a workspace), check whether it exists before retrying, so the retry " +
      "links it instead of creating it again."
    );
  }
  return null;
}

/**
 * Turn an HTTP failure into the sentence the agent (and the user) should see.
 *
 * The API already returns a `message` it marks safe to surface, plus a stable
 * `code` and a `request_id` for support. Lead with those and drop the URL,
 * which only adds noise once the server has answered. Keep the URL for
 * non-JSON bodies, where the usual cause is a wrong INFRACODEBASE_API_URL.
 */
export function formatApiError(
  status: number,
  body: string,
  path: string,
  baseUrl: string,
  authKind: "oauth" | "legacy_token" = "legacy_token"
): string {
  const parsed = parseErrorBody(body);
  if (!parsed) {
    const raw = body.length > MAX_RAW_BODY ? `${body.slice(0, MAX_RAW_BODY)}…` : body;
    return `API request failed: ${status} ${baseUrl}${path}\n${raw}`;
  }
  const tag = [
    parsed.code ?? parsed.type,
    `HTTP ${status}`,
    parsed.request_id && `request ${parsed.request_id}`,
  ]
    .filter(Boolean)
    .join(", ");
  const param = parsed.param ? ` (param: ${parsed.param})` : "";
  const head = `${parsed.message}${param} [${tag}]`;
  const hint = hintFor(status, parsed, baseUrl, authKind);
  return hint ? `${head}\n${hint}` : head;
}

export class ApiError extends Error {
  /** True when the body was the API's JSON envelope (a `message` string), as opposed to a proxy page or plain text. */
  public envelope: boolean;
  public errorResponse: ApiErrorBody | null;
  /** Stable machine-readable code from the envelope, when the body was one and it carried a code. */
  public code?: string;
  public requestId?: string;

  constructor(
    public status: number,
    public body: string,
    public path: string,
    public baseUrl = "",
    authKind: "oauth" | "legacy_token" = "legacy_token"
  ) {
    super(formatApiError(status, body, path, baseUrl, authKind));
    this.name = "ApiError";
    const parsed = parseErrorBody(body);
    this.envelope = parsed !== null;
    this.errorResponse = parsed;
    this.code = parsed?.code;
    this.requestId = parsed?.request_id;
  }
}
