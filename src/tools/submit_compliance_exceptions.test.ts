import { describe, it, expect, vi } from "vitest";
import { ApiError } from "../client.js";
import { mockClient, mockContext } from "../test-helpers.js";
import {
  submitComplianceExceptions,
  REQUESTED_NEXT,
  GRANTED_NEXT,
  FAILED_NEXT,
  PIN_MISS_NEXT,
} from "./submit_compliance_exceptions.js";

const ctxWith = (methods: Parameters<typeof mockClient>[0]) =>
  mockContext({
    client: mockClient(methods),
    getEnterpriseForWorkspace: vi.fn().mockResolvedValue("ent_1"),
  });

const apiError = (status: number, code: string) =>
  new ApiError(status, JSON.stringify({ type: "permission_error", code, message: code }), "/x");

const leftovers = [
  { rule_id: "lt_1", type: "not_applicable", justification: "Defender is enabled per subscription." },
  { rule_id: "im_7", type: "not_applicable", justification: "Conditional access is a tenant setting." },
  { rule_id: "ns_1", type: "not_applicable", justification: "NSGs belong to the network team." },
];

const pending = (rule_id: string) => ({ rule_id, rule_title: rule_id, state: "pending", request_number: 1 });

type Result = {
  requested: unknown[];
  granted: unknown[];
  failed: Array<{ rule_id: string; code?: string }>;
  stopped?: { code?: string };
  not_attempted?: string[];
  next: string;
};

describe("submit_compliance_exceptions", () => {
  it("sends the matched checkout branch for each unpinned rule", async () => {
    const submit = vi.fn(async () => pending("lt_1"));
    const ctx = ctxWith({ submitComplianceException: submit });
    ctx.getWorkspaceRepo = vi.fn().mockResolvedValue({ owner: "acme", name: "infra" });
    ctx.resolveBranch = vi.fn().mockResolvedValue({ branch: "feature/demo" });

    await submitComplianceExceptions.run(ctx, { workspace_id: "ws_1", exceptions: leftovers });

    expect(ctx.resolveBranch).toHaveBeenCalledWith(undefined, { repo: { owner: "acme", name: "infra" } });
    expect(submit).toHaveBeenCalledTimes(3);
    for (const call of submit.mock.calls) {
      expect(call).toEqual(["ent_1", "ws_1", expect.objectContaining({ branch: "feature/demo" })]);
    }
  });

  it("pins the branch's current evaluation, so several checks at its head aren't ambiguous", async () => {
    const submit = vi.fn(async () => pending("lt_1"));
    const latest = vi.fn().mockResolvedValue({ id: "eval_head", status: "completed" });
    const ctx = ctxWith({ submitComplianceException: submit, getComplianceEvaluation: latest });
    ctx.getWorkspaceRepo = vi.fn().mockResolvedValue({ owner: "acme", name: "infra" });
    ctx.resolveBranch = vi.fn().mockResolvedValue({ branch: "feature/demo" });

    await submitComplianceExceptions.run(ctx, { workspace_id: "ws_1", exceptions: leftovers });

    expect(latest).toHaveBeenCalledTimes(1);
    expect(latest).toHaveBeenCalledWith("ent_1", "ws_1", undefined, "feature/demo");
    for (const call of submit.mock.calls) {
      expect(call).toEqual([
        "ent_1",
        "ws_1",
        expect.objectContaining({ branch: "feature/demo", evaluation_id: "eval_head" }),
      ]);
    }
  });

  it("sends the branch alone when it has no completed evaluation, so the server says to check the head", async () => {
    const submit = vi.fn(async () => pending("lt_1"));
    const latest = vi.fn().mockRejectedValue(apiError(404, "evaluation_not_found"));
    const ctx = ctxWith({ submitComplianceException: submit, getComplianceEvaluation: latest });

    await submitComplianceExceptions.run(ctx, {
      workspace_id: "ws_1",
      branch: "feature/demo",
      exceptions: leftovers.slice(0, 1),
    });

    expect(submit).toHaveBeenCalledWith("ent_1", "ws_1", expect.objectContaining({ branch: "feature/demo" }));
    expect(submit.mock.calls[0][2]).not.toHaveProperty("evaluation_id", expect.anything());
  });

  it("doesn't accept a rule against a newer check at the head that didn't cover it, and says which ID to send", async () => {
    // Two completed checks at the same head: the older covered lt_1 and im_7,
    // the newer (the branch's current evaluation) only lt_1.
    const coverage: Record<string, string[]> = { eval_old: ["lt_1", "im_7"], eval_new: ["lt_1"] };
    const submit = vi.fn(async (_e: string, _w: string, body: { rule_id: string; evaluation_id?: string }) => {
      if (!body.evaluation_id || !coverage[body.evaluation_id]?.includes(body.rule_id)) {
        throw new ApiError(
          422,
          JSON.stringify({
            code: "exception_not_allowed",
            message:
              "This rule has no matching finding in the selected evaluation at the branch head. Run a check that covers this rule on the head and review its finding.",
          }),
          "/x"
        );
      }
      return pending(body.rule_id);
    });
    const latest = vi.fn().mockResolvedValue({ id: "eval_new", status: "completed" });
    const ctx = ctxWith({ submitComplianceException: submit, getComplianceEvaluation: latest });
    const both = leftovers.slice(0, 2);

    const inferred = (await submitComplianceExceptions.run(ctx, {
      workspace_id: "ws_1",
      branch: "feature/demo",
      exceptions: both,
    })) as Result & { failed: Array<{ rule_id: string; next?: string }> };

    expect(inferred.requested).toEqual([pending("lt_1")]);
    expect(inferred.failed).toEqual([
      expect.objectContaining({ rule_id: "im_7", code: "exception_not_allowed", next: PIN_MISS_NEXT }),
    ]);
    expect(PIN_MISS_NEXT).toContain("resubmit this rule with the evaluation_id");

    // Resubmitting with the older check's ID is honored as given.
    latest.mockClear();
    submit.mockClear();
    const explicit = (await submitComplianceExceptions.run(ctx, {
      workspace_id: "ws_1",
      branch: "feature/demo",
      evaluation_id: "eval_old",
      exceptions: both.slice(1),
    })) as Result;
    expect(latest).not.toHaveBeenCalled();
    expect(submit).toHaveBeenCalledWith(
      "ent_1",
      "ws_1",
      expect.objectContaining({ rule_id: "im_7", branch: "feature/demo", evaluation_id: "eval_old" })
    );
    expect(explicit.requested).toEqual([pending("im_7")]);

    // A miss on an ID the agent chose itself gets the general guidance only.
    const missed = (await submitComplianceExceptions.run(ctx, {
      workspace_id: "ws_1",
      branch: "feature/demo",
      evaluation_id: "eval_new",
      exceptions: both.slice(1),
    })) as Result & { failed: Array<{ next?: string }> };
    expect(missed.failed[0]).not.toHaveProperty("next");
    expect(missed.next).toBe(FAILED_NEXT);
  });

  it("tells the agent what to do about an ambiguous head or a running evaluation", () => {
    expect(FAILED_NEXT).toContain("resubmit with the evaluation_id");
    expect(FAILED_NEXT).toContain("wait_for_compliance_evaluation");
  });

  it("forwards both the explicit branch and the reviewed evaluation without checking the checkout", async () => {
    const submit = vi.fn().mockResolvedValue(pending("lt_1"));
    const ctx = ctxWith({ submitComplianceException: submit });

    await submitComplianceExceptions.run(ctx, {
      workspace_id: "ws_1",
      branch: "feature/demo",
      evaluation_id: "eval_1",
      exceptions: leftovers.slice(0, 1),
    });

    expect(ctx.getWorkspaceRepo).not.toHaveBeenCalled();
    expect(submit).toHaveBeenCalledWith(
      "ent_1",
      "ws_1",
      expect.objectContaining({ branch: "feature/demo", evaluation_id: "eval_1" })
    );
  });

  it("submits nothing when a linked workspace has no matching checkout", async () => {
    const submit = vi.fn();
    const ctx = ctxWith({ submitComplianceException: submit });
    ctx.getWorkspaceRepo = vi.fn().mockResolvedValue({ owner: "acme", name: "infra" });
    ctx.resolveBranch = vi.fn().mockResolvedValue({ branch: null, reason: "other_repo" });

    await expect(
      submitComplianceExceptions.run(ctx, { workspace_id: "ws_1", exceptions: leftovers })
    ).rejects.toThrow(/Pass the branch name or the evaluation ID/);
    expect(submit).not.toHaveBeenCalled();
  });

  it("requests review by default, one call per rule", async () => {
    const submit = vi.fn(async (_e: string, _w: string, body: { rule_id: string }) =>
      pending(body.rule_id)
    );
    const ctx = ctxWith({ submitComplianceException: submit });

    const result = (await submitComplianceExceptions.run(ctx, {
      workspace_id: "ws_1",
      exceptions: leftovers.slice(0, 2),
    })) as Result;

    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit.mock.calls[0]).toEqual([
      "ent_1",
      "ws_1",
      {
        rule_id: "lt_1",
        type: "not_applicable",
        justification: "Defender is enabled per subscription.",
        expires_in_days: undefined,
        evaluation_id: undefined,
        mode: "request",
      },
    ]);
    expect(result.requested).toHaveLength(2);
    expect(result.granted).toHaveLength(0);
    expect(result.next).toBe(REQUESTED_NEXT);
  });

  it("asks the server to grant only when grant is set, and says the result is final", async () => {
    const submit = vi.fn(async () => ({
      rule_id: "lt_1",
      rule_title: "Defender",
      state: "active",
      request_number: null,
    }));
    const ctx = ctxWith({ submitComplianceException: submit });

    const result = (await submitComplianceExceptions.run(ctx, {
      workspace_id: "ws_1",
      exceptions: [leftovers[0]],
      grant: true,
    })) as Result;

    expect(submit.mock.calls[0][2]).toMatchObject({ mode: "grant" });
    expect(result.granted).toHaveLength(1);
    expect(result.next).toBe(GRANTED_NEXT);
  });

  it("keeps going past a rule-specific failure and reports its code", async () => {
    const submit = vi
      .fn()
      .mockRejectedValueOnce(apiError(403, "rule_not_overridable"))
      .mockResolvedValueOnce(pending("im_7"));
    const ctx = ctxWith({ submitComplianceException: submit });

    const result = (await submitComplianceExceptions.run(ctx, {
      workspace_id: "ws_1",
      exceptions: leftovers.slice(0, 2),
    })) as Result;

    expect(result.requested).toHaveLength(1);
    expect(result.failed).toEqual([
      expect.objectContaining({ rule_id: "lt_1", code: "rule_not_overridable" }),
    ]);
    expect(result.next).toBe(`${REQUESTED_NEXT} ${FAILED_NEXT}`);
  });

  it("fails the call outright when a caller-level error hits before anything succeeds", async () => {
    const submit = vi.fn().mockRejectedValue(apiError(403, "user_context_required"));
    const ctx = ctxWith({ submitComplianceException: submit });

    await expect(
      submitComplianceExceptions.run(ctx, { workspace_id: "ws_1", exceptions: leftovers })
    ).rejects.toBeInstanceOf(ApiError);
    // One call, not one per rule.
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("stops mid-batch on a caller-level error, keeping what went through", async () => {
    const submit = vi
      .fn()
      .mockResolvedValueOnce(pending("lt_1"))
      .mockRejectedValueOnce(apiError(401, "unauthorized"));
    const ctx = ctxWith({ submitComplianceException: submit });

    const result = (await submitComplianceExceptions.run(ctx, {
      workspace_id: "ws_1",
      exceptions: leftovers,
    })) as Result;

    expect(submit).toHaveBeenCalledTimes(2);
    expect(result.requested).toHaveLength(1);
    expect(result.stopped).toMatchObject({ code: "unauthorized" });
    expect(result.not_attempted).toEqual(["im_7", "ns_1"]);
    expect(result.next).toContain(REQUESTED_NEXT);
    expect(result.next).toContain("not_attempted");
  });

  it("stops on a 403 unauthorized (deactivated account) rather than retrying every rule", async () => {
    const submit = vi
      .fn()
      .mockResolvedValueOnce(pending("lt_1"))
      .mockRejectedValueOnce(apiError(403, "unauthorized"));
    const ctx = ctxWith({ submitComplianceException: submit });

    const result = (await submitComplianceExceptions.run(ctx, {
      workspace_id: "ws_1",
      exceptions: leftovers,
    })) as Result;

    expect(submit).toHaveBeenCalledTimes(2);
    expect(result.stopped).toMatchObject({ code: "unauthorized" });
    expect(result.not_attempted).toEqual(["im_7", "ns_1"]);
  });

  it("keeps earlier rule failures when a caller-level error stops the batch", async () => {
    const submit = vi
      .fn()
      .mockRejectedValueOnce(apiError(404, "rule_not_found"))
      .mockRejectedValueOnce(apiError(401, "unauthorized"));
    const ctx = ctxWith({ submitComplianceException: submit });

    const result = (await submitComplianceExceptions.run(ctx, {
      workspace_id: "ws_1",
      exceptions: leftovers,
    })) as Result;

    expect(result.failed).toEqual([expect.objectContaining({ rule_id: "lt_1", code: "rule_not_found" })]);
    expect(result.stopped).toMatchObject({ code: "unauthorized" });
    expect(result.not_attempted).toEqual(["im_7", "ns_1"]);
  });

  it("offers to request instead when a grant is refused", async () => {
    const submit = vi
      .fn()
      .mockResolvedValueOnce({ rule_id: "lt_1", rule_title: "x", state: "active", request_number: null })
      .mockRejectedValueOnce(apiError(403, "cannot_approve_compliance"));
    const ctx = ctxWith({ submitComplianceException: submit });

    const result = (await submitComplianceExceptions.run(ctx, {
      workspace_id: "ws_1",
      exceptions: leftovers,
      grant: true,
    })) as Result;

    expect(result.not_attempted).toEqual(["im_7", "ns_1"]);
    expect(result.next).toContain("submit the same exceptions as requests");
  });
});
