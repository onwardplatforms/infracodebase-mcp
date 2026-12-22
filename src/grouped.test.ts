import { z } from "zod";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "./client.js";
import {
  computeNext,
  approvalResult,
  argumentsError,
  confirmation,
  confirmDecision,
  withClientId,
  executeGrouped,
  inferScope,
  matchRoute,
  type GroupedContext,
  type GroupedTool,
} from "./grouped.js";
import { forgetContext, rememberContext } from "./session-context.js";

const lifecycle = {
  field: "lifecycle",
  map: { queued: "running", running: "running", waiting: "waiting", succeeded: "succeeded", failed: "failed", cancelled: "cancelled" },
};

const evaluation: GroupedTool = {
  name: "get_compliance_evaluation",
  title: "Read a compliance evaluation",
  toolset: "core",
  description: "",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  selectors: {},
  includes: { findings: "Findings." },
  wait: true,
  inputSchema: { type: "object", properties: { workspace_id: {}, enterprise_id: {}, ref: {}, evaluation_id: {}, wait: {}, include: {} } },
  outputSchema: {},
  routes: [
    {
      operation_id: "compliance.evaluations.latest",
      args: { workspace_id: "$input.workspace_id", enterprise_id: "$input.enterprise_id", ref: "$input.ref" },
      ids: { evaluation_id: "id" },
      state: lifecycle,
      poll: { operation_id: "compliance.evaluations.get", args: { evaluation_id: "$result.id" } },
    },
    {
      operation_id: "compliance.evaluations.get",
      requires: ["evaluation_id"],
      args: { workspace_id: "$input.workspace_id", enterprise_id: "$input.enterprise_id", evaluation_id: "$input.evaluation_id", wait: "$input.wait" },
      ids: { evaluation_id: "id" },
      state: lifecycle,
    },
    {
      include: "findings",
      operation_id: "compliance.evaluations.findings",
      args: { workspace_id: "$input.workspace_id", evaluation_id: "$result.id" },
      ids: {},
    },
  ],
  next: [
    {
      when: { state: "running" },
      why: "to get the result once it finishes",
      call: { tool: "get_compliance_evaluation", arguments: { evaluation_id: "$ids.evaluation_id", wait: 300 } },
    },
    {
      when: { state: "succeeded", field: { path: "fail_count", gt: 0 } },
      why: "to request an exception",
      call: { tool: "submit_compliance_exceptions", arguments: { evaluation_id: "$ids.evaluation_id" } },
    },
  ],
  examples: [{ workspace_id: "ws-1", ref: "main" }],
};

const ruleset: GroupedTool = {
  ...evaluation,
  name: "edit_ruleset",
  title: "Edit a ruleset",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  selectors: { scope: { personal: "Yours.", enterprise: "The enterprise's.", workspace: "A workspace's." } },
  wait: false,
  includes: undefined,
  inputSchema: { type: "object", properties: { scope: {}, workspace_id: {}, enterprise_id: {}, ruleset_id: {}, title: {} } },
  routes: (["personal", "enterprise", "workspace"] as const).map((scope) => ({
    select: { scope },
    operation_id: scope + ".rulesets.changes.submit",
    args: { workspace_id: "$input.workspace_id", enterprise_id: "$input.enterprise_id", ruleset_id: "$input.ruleset_id", title: "$input.title" },
    ids: { review_id: "review_id" },
    outcome: { field: "outcome", map: { submitted: "proposed", published: "applied" }, otherwise: "applied" },
  })),
  next: [{ when: { outcome: "proposed" }, why: "an approver decides it", person: { role: "ruleset approver", action: "decide the review" } }],
  examples: [{ scope: "enterprise", enterprise_id: "ent-1", ruleset_id: "rs-1" }],
};

function context(responses: Record<string, unknown[]>, extra: Partial<GroupedContext> = {}) {
  const calls: { id: string; args: Record<string, unknown> }[] = [];
  const ctx: GroupedContext = {
    invoke: async (id, args) => {
      calls.push({ id, args });
      const queue = responses[id];
      if (!queue?.length) throw new Error("unexpected call " + id);
      const next = queue.length > 1 ? queue.shift() : queue[0];
      if (next instanceof Error) throw next;
      return { status: 200, data: next as Record<string, unknown>, etag: null };
    },
    operation: (id) => ({
      inputSchema: {},
      waitArg: id === "compliance.evaluations.get",
      idempotencyArg: id.endsWith("changes.submit") ? "request_id" : undefined,
    }),
    directory: new Map([
      ["get_compliance_evaluation", { toolset: "core", loaded: true }],
      ["submit_compliance_exceptions", { toolset: "core", loaded: true }],
    ]),
    ...extra,
  };
  return { ctx, calls };
}

afterEach(() => forgetContext());

describe("routes and scope", () => {
  it("picks the most specific route and ignores includes", () => {
    expect(matchRoute(evaluation, { ref: "main" })[0].operation_id).toBe("compliance.evaluations.latest");
    expect(matchRoute(evaluation, { evaluation_id: "ev-1" })[0].operation_id).toBe("compliance.evaluations.get");
  });

  it("infers scope from IDs, never personal, and fills IDs from the session's repository", () => {
    expect(inferScope(ruleset, { workspace_id: "ws-1" }).scope).toBe("workspace");
    expect(inferScope(ruleset, { enterprise_id: "ent-1" }).scope).toBe("enterprise");
    expect(inferScope(ruleset, {}).scope).toBeUndefined();
    rememberContext({ enterprise: { id: "ent-1", name: "Acme" }, workspace: { id: "ws-1", name: "payments" } });
    expect(inferScope(ruleset, {})).toMatchObject({ scope: "workspace", workspace_id: "ws-1", enterprise_id: "ent-1" });
    expect(inferScope(ruleset, { scope: "personal" })).toEqual({ scope: "personal" });
  });
});

describe("executeGrouped", () => {
  it("fills the repository's workspace only where the operation acts on a workspace", async () => {
    rememberContext({ enterprise: { id: "ent-1", name: "Acme" }, workspace: { id: "ws-1", name: "payments" } });
    const pending: GroupedTool = {
      ...evaluation,
      name: "list_pending_decisions",
      includes: undefined,
      wait: false,
      inputSchema: { type: "object", properties: { enterprise_id: {}, workspace_id: {} } },
      routes: [
        {
          operation_id: "decisions.pending.list",
          args: { enterprise_id: "$input.enterprise_id", workspace_id: "$input.workspace_id" },
          ids: {},
        },
      ],
      next: [],
    };
    const paths: Record<string, string[]> = {
      "decisions.pending.list": ["enterprise_id"],
      "compliance.evaluations.latest": ["enterprise_id", "workspace_id"],
    };
    const { ctx, calls } = context(
      {
        "decisions.pending.list": [{ data: [] }],
        "compliance.evaluations.latest": [{ id: "ev-1", lifecycle: "succeeded", fail_count: 0 }],
      },
      { operation: (id) => ({ inputSchema: {}, pathArgs: paths[id] }) },
    );
    await executeGrouped(pending, {}, ctx);
    await executeGrouped(pending, { workspace_id: "ws-2" }, ctx);
    await executeGrouped(evaluation, { ref: "main" }, ctx);
    expect(calls.map((c) => c.args)).toEqual([
      { enterprise_id: "ent-1" },
      { enterprise_id: "ent-1", workspace_id: "ws-2" },
      { enterprise_id: "ent-1", workspace_id: "ws-1", ref: "main" },
    ]);
  });

  it("teaches the selector values and an example when scope can't be inferred", async () => {
    const { ctx, calls } = context({});
    const result = await executeGrouped(ruleset, { ruleset_id: "rs-1" }, ctx);
    expect(result.isError).toBe(true);
    expect(calls).toEqual([]);
    const data = result.structuredContent.data as { help: string[] };
    expect(data.help.join(" ")).toContain("scope is one of: personal");
    expect(result.structuredContent.next).toEqual([
      { tool: "edit_ruleset", arguments: ruleset.examples[0], when: "a valid call, to adapt" },
    ]);
  });

  it("waits by following the latest evaluation by ID, reports progress, then lists both ways forward", async () => {
    const progress = vi.fn(async () => {});
    const { ctx, calls } = context(
      {
        "compliance.evaluations.latest": [{ id: "ev-1", lifecycle: "running", fail_count: 0 }],
        "compliance.evaluations.get": [
          { id: "ev-1", lifecycle: "running" },
          { id: "ev-1", lifecycle: "succeeded", fail_count: 2, branch: "main" },
        ],
        "compliance.evaluations.findings": [{ findings: [{ rule_id: "r-1" }] }],
      },
      { progress },
    );
    const result = await executeGrouped(evaluation, { workspace_id: "ws-1", ref: "main", wait: 120, include: ["findings"] }, ctx);
    expect(result.isError).toBeUndefined();
    expect(calls.map((c) => c.id)).toEqual([
      "compliance.evaluations.latest",
      "compliance.evaluations.get",
      "compliance.evaluations.get",
      "compliance.evaluations.findings",
    ]);
    // The server waits at most 30 seconds a call; the package repeats it.
    expect(calls[1].args).toMatchObject({ evaluation_id: "ev-1", wait: 30 });
    expect(calls[3].args).toMatchObject({ evaluation_id: "ev-1" });
    expect(progress).toHaveBeenCalled();
    const out = result.structuredContent;
    expect(out.state).toBe("succeeded");
    expect((out.data as Record<string, unknown>).findings).toEqual({ findings: [{ rule_id: "r-1" }] });
    expect(out.next).toEqual([
      { tool: "submit_compliance_exceptions", arguments: { evaluation_id: "ev-1", workspace_id: "ws-1" }, when: "to request an exception" },
    ]);
  });

  it("returns the whole result as JSON in the text, after its summary", async () => {
    const { ctx } = context({ "compliance.evaluations.latest": [{ id: "ev-1", lifecycle: "succeeded", fail_count: 0 }] });
    const result = await executeGrouped(evaluation, { workspace_id: "ws-1", ref: "main" }, ctx);
    const [summary, json] = result.content[0].text.split("\n");
    expect(summary).toBe(result.structuredContent.summary);
    expect(JSON.parse(json)).toEqual(result.structuredContent);
  });

  it("keeps a failed include under its key without failing the call", async () => {
    const { ctx } = context({
      "compliance.evaluations.latest": [{ id: "ev-1", lifecycle: "succeeded" }],
      "compliance.evaluations.findings": [new ApiError(403, JSON.stringify({ code: "missing_permission", message: "No." }), "/x")],
    });
    const result = await executeGrouped(evaluation, { workspace_id: "ws-1", include: ["findings"] }, ctx);
    expect(result.isError).toBeUndefined();
    expect((result.structuredContent.data as Record<string, unknown>).findings).toMatchObject({ error: { code: "missing_permission" } });
  });

  it("generates a request ID for a write, reports the outcome and names who decides", async () => {
    const { ctx, calls } = context({ "enterprise.rulesets.changes.submit": [{ outcome: "submitted", review_id: "rev-1" }] });
    const result = await executeGrouped(ruleset, { enterprise_id: "ent-1", ruleset_id: "rs-1", title: "Baseline" }, ctx);
    expect(calls[0].args.request_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.structuredContent).toMatchObject({
      outcome: "proposed",
      ids: { review_id: "rev-1", enterprise_id: "ent-1" },
      request_id: calls[0].args.request_id,
      next: [{ person: "ruleset approver", action: "decide the review", when: "an approver decides it" }],
    });
  });

  it("names each argument that doesn't fit, not the raw validation issues", async () => {
    const invalid = z.object({ client_id: z.string(), run: z.object({ slug: z.string() }) }).safeParse({ run: {} }).error!;
    const { ctx } = context({ "enterprise.rulesets.changes.submit": [invalid] });
    const result = await executeGrouped(ruleset, { enterprise_id: "ent-1", ruleset_id: "rs-1" }, ctx);
    expect(result.isError).toBe(true);
    expect(result.structuredContent.data).toMatchObject({ code: "invalid_arguments" });
    expect(result.structuredContent.summary).toContain("client_id: ");
    expect(argumentsError(z.object({ a: z.string() }).strict().safeParse({ b: 1 }).error!, { properties: { a: {} }, required: ["a"] })).toMatchObject({
      message: expect.stringContaining("Not an argument of this operation: b."),
      accepts: ["a"],
      required: ["a"],
    });
    expect(result.structuredContent.summary).toContain("run.slug: ");
    expect(result.structuredContent.summary).not.toContain('"code"');
  });

  it("reports the kernel's approval refusal as a proposal with the link, not an error", async () => {
    const refusal = new ApiError(
      403,
      JSON.stringify({ code: "approval_requires_person", message: "Open the proposal.", details: { proposal_id: "p-1", action_path: "/approvals/p-1" } }),
      "/x",
      "https://app.example.org/api/v1",
    );
    const { ctx } = context({ "enterprise.rulesets.changes.submit": [refusal] });
    const result = await executeGrouped(ruleset, { enterprise_id: "ent-1", ruleset_id: "rs-1" }, ctx);
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      outcome: "proposed",
      ids: { proposal_id: "p-1" },
      web_url: "https://app.example.org/approvals/p-1",
    });
  });

  // A direct ruleset edit the enterprise doesn't let agents approve is refused
  // and saves nothing, but was reported as a proposal waiting for a person.
  it("reports an approval refusal that saved no proposal as refused, not proposed", async () => {
    const refusal = new ApiError(
      403,
      JSON.stringify({ code: "approval_requires_person", message: "A person must confirm this change.", details: { approval: "ruleset_review" } }),
      "/x",
      "https://app.example.org/api/v1",
    );
    const { ctx } = context({ "enterprise.rulesets.changes.submit": [refusal] });
    const result = await executeGrouped(ruleset, { enterprise_id: "ent-1", ruleset_id: "rs-1" }, ctx);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ outcome: "refused" });
    expect(String(result.structuredContent.summary)).toContain("Nothing was saved.");
    expect(JSON.stringify(result.structuredContent)).not.toContain("confirm the proposal");
  });
});

describe("refusals that save nothing, and runs still going", () => {
  const refusal = (details: Record<string, unknown>) =>
    new ApiError(
      403,
      JSON.stringify({ code: "approval_requires_person", message: "An authorized person must confirm this decision in the product.", details }),
      "/x",
      "https://app.example.org/api/v1",
    );

  // An exception decision an agent may not make carries the page where a person
  // decides it, but saves nothing: it was reported as a proposal to confirm.
  it("reports a refusal with only a link as refused, pointing the person at the page", async () => {
    const { ctx } = context({ "enterprise.rulesets.changes.submit": [refusal({ action_path: "/w/exceptions/e-1" })] });
    const result = await executeGrouped(ruleset, { enterprise_id: "ent-1", ruleset_id: "rs-1" }, ctx);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      outcome: "refused",
      ids: {},
      web_url: "https://app.example.org/w/exceptions/e-1",
      next: [{ person: "a person who can decide", web_url: "https://app.example.org/w/exceptions/e-1" }],
    });
    expect(String(result.structuredContent.summary)).toContain("Nothing was saved.");
    expect(JSON.stringify(result.structuredContent)).not.toContain("confirm the proposal");
  });

  it("gives the same answer through call_operation's helper", () => {
    const saved = approvalResult(refusal({ proposal_id: "p-2" }), {});
    expect(saved?.structuredContent).toMatchObject({ outcome: "proposed", ids: { proposal_id: "p-2" } });
    expect(saved?.isError).toBeUndefined();
    const linkOnly = approvalResult(refusal({ action_path: "/w/exceptions/e-1" }), {});
    expect(linkOnly?.structuredContent).toMatchObject({ outcome: "refused" });
    expect(linkOnly?.isError).toBe(true);
    expect(approvalResult(new ApiError(404, JSON.stringify({ code: "not_found" }), "/x"), {})).toBeUndefined();
  });

  const inProgress = new ApiError(
    409,
    JSON.stringify({ code: "evaluation_in_progress", message: "The check of feature/x is still running.", details: { evaluation_id: "ev-run", commit_sha: "abc" } }),
    "/x",
  );

  // The push hint asks for ref plus wait; the latest read answers 409 while the
  // branch's only check runs, and wait never engaged.
  it("waits on the running evaluation a latest read names", async () => {
    const { ctx, calls } = context({
      "compliance.evaluations.latest": [inProgress],
      "compliance.evaluations.get": [{ id: "ev-run", lifecycle: "running" }, { id: "ev-run", lifecycle: "succeeded", score: 90 }],
    });
    const result = await executeGrouped(evaluation, { workspace_id: "ws-1", ref: "feature/x", wait: 60 }, ctx);
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ state: "succeeded", ids: { evaluation_id: "ev-run" } });
    expect(calls.map((c) => c.id)).toEqual(["compliance.evaluations.latest", "compliance.evaluations.get", "compliance.evaluations.get"]);
    expect(calls[1].args).toMatchObject({ evaluation_id: "ev-run" });
  });

  it("without wait, names the running evaluation and how to wait on it", async () => {
    const { ctx, calls } = context({ "compliance.evaluations.latest": [inProgress] });
    const result = await executeGrouped(evaluation, { workspace_id: "ws-1", ref: "feature/x" }, ctx);
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(1);
    expect(result.structuredContent).toMatchObject({
      ids: { evaluation_id: "ev-run" },
      next: [{ tool: "get_compliance_evaluation", arguments: { evaluation_id: "ev-run", wait: 300 } }],
    });
  });
});

describe("rendering", () => {
  const render = (format: string, mime: string, error?: Error) => {
    const tool: GroupedTool = { ...evaluation, name: "check_diagram", wait: false, routes: [{ operation_id: "diagrams.render", args: { format: "$input.format" }, ids: {} }] };
    const { ctx } = context({ "diagrams.render": [error ?? { mime_type: mime, data: "QUJD" }] });
    return executeGrouped(tool, { format }, ctx);
  };

  it("sends a PNG as an image part and an SVG as data the model can read", async () => {
    const png = await render("png", "image/png");
    expect(png.content.filter((c) => c.type === "image")).toEqual([{ type: "image", mimeType: "image/png", data: "QUJD" }]);
    const svg = await render("svg", "image/svg+xml");
    expect(svg.content.some((c) => c.type === "image")).toBe(false);
    expect(svg.structuredContent.data).toMatchObject({ mime_type: "image/svg+xml", data: "QUJD" });
  });

  it("sends no image part with an error", async () => {
    const failed = await render("png", "image/png", new ApiError(503, JSON.stringify({ code: "snapshot_unavailable", message: "Try again." }), "/x"));
    expect(failed.isError).toBe(true);
    expect(failed.content.some((c) => c.type === "image")).toBe(false);
  });
});

describe("outcome values", () => {
  // A manifest from a newer app may name an outcome this package doesn't know;
  // it is not passed on as if it were one.
  it("never reports an outcome it doesn't know", async () => {
    const tool: GroupedTool = { ...ruleset, routes: ruleset.routes.map((r) => ({ ...r, outcome: { field: "outcome", map: { staged: "deferred" }, otherwise: "postponed" } })) };
    const { ctx } = context({ "enterprise.rulesets.changes.submit": [{ outcome: "staged" }] });
    const result = await executeGrouped(tool, { enterprise_id: "ent-1", ruleset_id: "rs-1" }, ctx);
    expect(["applied", "proposed", "queued", "refused"]).toContain(result.structuredContent.outcome);
  });
});

describe("computeNext", () => {
  it("drops a step whose ID the result doesn't carry, and names the toolset to load", () => {
    const directory = new Map([["get_compliance_evaluation", { toolset: "analytics", loaded: false }]]);
    expect(computeNext(evaluation, { input: {}, data: {}, ids: {}, state: "running" }, directory)).toEqual([]);
    expect(computeNext(evaluation, { input: {}, data: {}, ids: { evaluation_id: "ev-1" }, state: "running" }, directory)).toEqual([
      { tool: "get_compliance_evaluation", arguments: { evaluation_id: "ev-1", wait: 300 }, when: "to get the result once it finishes", toolset: "analytics" },
    ]);
  });
});

describe("confirmDecision", () => {
  const decide = { ...ruleset, name: "decide" };
  it("fills a required client_id from the request ID, the same on every retry", () => {
    const schema = { required: ["client_id", "run"] };
    const first = withClientId(schema, { run: {} }, "release-2026-12");
    expect(first.client_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(withClientId(schema, { run: {} }, "release-2026-12").client_id).toBe(first.client_id);
    expect(withClientId(schema, { run: {} }, "release-2026-13").client_id).not.toBe(first.client_id);
    expect(withClientId(schema, { run: {}, client_id: "mine" }, "x").client_id).toBe("mine");
    expect(withClientId({ required: ["run"] }, { run: {} }, "x")).not.toHaveProperty("client_id");
  });

  it("refuses only on an explicit no, and sends a dismissed prompt to a person as a proposal", () => {
    expect(confirmation({ action: "accept", content: { confirm: true } })).toBe("accept");
    // A client that submits the prompt without echoing the box still means yes.
    expect(confirmation({ action: "accept" })).toBe("accept");
    expect(confirmation({ action: "accept", content: {} })).toBe("accept");
    expect(confirmation({ action: "accept", content: { confirm: false } })).toBe("decline");
    expect(confirmation({ action: "decline" })).toBe("decline");
    expect(confirmation({ action: "cancel" })).toBe("unsupported");
  });

  it("sends nothing when the person declines", async () => {
    const result = await confirmDecision(decide, { kind: "exception", id: "r-1", decision: "approve" }, async () => "decline");
    expect(result?.structuredContent.outcome).toBe("refused");
  });
  it("goes on when the person accepts", async () => {
    expect(await confirmDecision(decide, { kind: "exception" }, async () => "accept")).toBeUndefined();
  });
});
