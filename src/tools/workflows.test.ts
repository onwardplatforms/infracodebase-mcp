import { z } from "zod";
import { TOOL_SHAPES } from "./validation.js";
import { describe, it, expect, vi } from "vitest";
import { ApiError } from "../client.js";
import { mockClient, mockContext } from "../test-helpers.js";
import { listWorkflows, LIST_NEXT, CANNOT_RUN_NEXT } from "./list_workflows.js";
import { startWorkflow } from "./start_workflow.js";
import { getWorkflowRun } from "./get_workflow_run.js";
import { rerunWorkflow } from "./rerun_workflow.js";
import { keepRequestId, NEXT, runNext } from "./workflow-run.js";

const workflow = {
  slug: "azure-inventory",
  name: "Azure inventory",
  launch_details: "Plan only\nTarget: Azure development\nState: Local",
  inputs: [{ key: "subscription", label: "Subscription", type: "string", required: true }],
  steps: [{ id: "inventory", label: "Inventory", kind: "agent", connections: ["Azure"] }],
};

function apiRun(overrides: Record<string, unknown> = {}) {
  return {
    id: "8d6c3f2e-0b7a-4b5e-9f1d-2a3b4c5d6e7f",
    slug: "azure-inventory",
    workflow_version: 2,
    status: "running",
    outcome: null,
    summary: null,
    current_step: { id: "inventory", label: "Inventory", status: "running", outputs: { big: 1 } },
    waiting_for: { kind: "agent", step_id: "inventory", summary: "The agent is working." },
    attention: null,
    steps: [
      { id: "inventory", label: "Inventory", kind: "agent", status: "running", verdict: null, outputs: {} },
    ],
    result: null,
    inputs: { subscription: "dev" },
    external_reference: null,
    run_url: "https://app.example/acme/infra/work/workflow-runs/8d6c3f2e-0b7a-4b5e-9f1d-2a3b4c5d6e7f",
    status_url: "/api/v1/...",
    created_at: "2026-11-30T10:00:00.000Z",
    completed_at: null,
    ...overrides,
  };
}

const ctxWith = (methods: Record<string, unknown>) =>
  mockContext({
    client: mockClient(methods),
    getEnterpriseForWorkspace: vi.fn().mockResolvedValue("ent_1"),
  });

describe("list_workflows", () => {
  it("returns each workflow's inputs and steps, and says how to start one", async () => {
    const list = vi.fn().mockResolvedValue({ can_run: true, data: [workflow] });
    const result = await listWorkflows.run(ctxWith({ listWorkflows: list }), { workspace_id: "ws_1" });
    expect(list).toHaveBeenCalledWith("ent_1", "ws_1");
    expect(result).toEqual({ can_run: true, workflows: [workflow], next: LIST_NEXT });
  });

  it("says the caller can't start them when they lack the permission", async () => {
    const list = vi.fn().mockResolvedValue({ can_run: false, data: [workflow] });
    const result = await listWorkflows.run(ctxWith({ listWorkflows: list }), { workspace_id: "ws_1" });
    expect(result).toMatchObject({ can_run: false, next: CANNOT_RUN_NEXT });
  });
});

describe("start_workflow", () => {
  it("starts the run with the caller's request ID and returns a trimmed view to share", async () => {
    const start = vi.fn().mockResolvedValue({ conversation_id: "c", workflow_run: apiRun(), warnings: [] });
    const requestId = "0f0e0d0c-0b0a-4908-8706-050403020100";
    const result = (await startWorkflow.run(ctxWith({ startWorkflowRun: start }), {
      workspace_id: "ws_1",
      slug: "azure-inventory",
      inputs: { subscription: "dev" },
      request_id: requestId,
      external_reference: { ticket: "RITM0012345" },
    })) as Record<string, any>;
    expect(start).toHaveBeenCalledWith("ent_1", "ws_1", {
      client_id: requestId,
      run: {
        slug: "azure-inventory",
        inputs: { subscription: "dev" },
        external_reference: { ticket: "RITM0012345" },
      },
    });
    expect(result.request_id).toBe(requestId);
    expect(result.run).toMatchObject({ id: apiRun().id, status: "running", run_url: apiRun().run_url });
    // The raw record stays in the evidence, not the agent's context.
    expect(result.run.current_step).toEqual({ id: "inventory", label: "Inventory", status: "running" });
    expect(result.run).not.toHaveProperty("status_url");
    expect(result.next).toBe(NEXT.inProgress);
  });

  it("requires a caller-generated request ID before dispatch", () => {
    const schema = z.object(TOOL_SHAPES.start_workflow);
    expect(schema.safeParse({ workspace_id: "ws_1", slug: "azure-inventory" }).success).toBe(false);
  });

  it("asks the agent to relay warnings found at start", async () => {
    const start = vi.fn().mockResolvedValue({
      conversation_id: "c",
      workflow_run: apiRun(),
      warnings: ["No one in this workspace can approve “Security approves”."],
    });
    const result = (await startWorkflow.run(ctxWith({ startWorkflowRun: start }), {
      workspace_id: "ws_1",
      slug: "azure-inventory",
      request_id: "0f0e0d0c-0b0a-4908-8706-050403020100",
    })) as Record<string, any>;
    expect(result.warnings).toHaveLength(1);
    expect(result.next).toMatch(/^Tell the user about each warning/);
  });
});

describe("get_workflow_run", () => {
  it("reads the run and says what to tell the user", async () => {
    const get = vi.fn().mockResolvedValue(
      apiRun({ status: "completed", outcome: "succeeded", result: { verdict: "verified" } })
    );
    const result = (await getWorkflowRun.run(ctxWith({ getWorkflowRun: get }), {
      workspace_id: "ws_1",
      run_id: apiRun().id,
    })) as Record<string, any>;
    expect(get).toHaveBeenCalledWith("ent_1", "ws_1", apiRun().id);
    expect(result).toMatchObject({ status: "completed", result: { verdict: "verified" }, next: NEXT.finished });
  });

  it("tells the agent a failed run stands, and to re-run it only after a fix", () => {
    const failed = apiRun({ status: "completed", outcome: "failed", result: { verdict: "not_verified" } });
    expect(runNext(failed)).toBe(NEXT.notVerified);
    expect(NEXT.notVerified).toContain("rerun_workflow");
    // A run already re-run points to its newer attempt instead.
    expect(runNext({ ...failed, retried_by: "1b2c3d4e-0000-4000-8000-000000000000" })).toBe(NEXT.superseded);
  });

  it("guides the agent by what the run is waiting for", () => {
    expect(runNext(apiRun({ status: "running", waiting_for: { kind: "queued" } }))).toBe(NEXT.queued);
    expect(NEXT.queued).toContain("do not start the workflow again");
    expect(runNext(apiRun({ status: "waiting", waiting_for: { kind: "approval", approvers_available: true } }))).toBe(NEXT.approval);
    expect(runNext(apiRun({ status: "waiting", waiting_for: { kind: "approval", approvers_available: false } }))).toBe(NEXT.noApprovers);
    expect(runNext(apiRun({ status: "waiting", waiting_for: { kind: "answer" } }))).toBe(NEXT.answer);
    expect(runNext(apiRun({ status: "waiting", waiting_for: { kind: "event" } }))).toBe(NEXT.event);
    expect(runNext(apiRun({ status: "needs_attention", waiting_for: { kind: "attention" } }))).toBe(NEXT.attention);
    expect(runNext(apiRun({ status: "cancelled", waiting_for: null }))).toBe(NEXT.cancelled);
    expect(runNext(apiRun({ status: "queued", waiting_for: { kind: "start" } }))).toBe(NEXT.inProgress);
    // A waiting kind this release doesn't know is relayed, not called "in progress".
    expect(runNext(apiRun({ status: "waiting", waiting_for: { kind: "schedule", summary: "Waits for 9am." } }))).toBe(
      NEXT.waiting
    );
  });

  it("tells the agent an interrupted step needs a person to check it and retry, not a re-run", () => {
    const interrupted = apiRun({
      status: "needs_attention",
      waiting_for: { kind: "attention" },
      attention: { reason: "agent_interrupted", step_id: "inventory", detail: "Cut off." },
    });
    expect(runNext(interrupted)).toBe(NEXT.interrupted);
    expect(NEXT.interrupted).toContain("retries the step in the app");
    expect(NEXT.interrupted).toContain("Don't start or re-run");
    expect(runNext({ ...interrupted, attention: { reason: "agent_failed" } })).toBe(NEXT.attention);
  });

  it("never reports a run whose evidence chain is broken as verified", async () => {
    const tampered = apiRun({
      status: "completed",
      outcome: "succeeded",
      summary: "All checks passed.",
      result: { verdict: "verified" },
      steps: [{ id: "check", status: "passed", verdict: "pass" }],
      evidence_intact: false,
    });
    const get = vi.fn().mockResolvedValue(tampered);
    const result = (await getWorkflowRun.run(ctxWith({ getWorkflowRun: get }), {
      workspace_id: "ws_1",
      run_id: apiRun().id,
    })) as Record<string, any>;
    expect(result).toMatchObject({
      id: tampered.id,
      run_url: tampered.run_url,
      evidence_intact: false,
      outcome: "succeeded",
      summary: null,
      result: { verdict: "evidence_unverifiable" },
      steps: [{ id: "check", verdict: null }],
      next: NEXT.evidenceBroken,
    });

    get.mockResolvedValue({ ...tampered, evidence_intact: true });
    await expect(getWorkflowRun.run(ctxWith({ getWorkflowRun: get }), {
      workspace_id: "ws_1",
      run_id: tampered.id,
    })).resolves.toMatchObject({
      evidence_intact: true,
      outcome: "succeeded",
      result: { verdict: "verified" },
      steps: [{ id: "check", verdict: "pass" }],
      next: NEXT.finished,
    });
  });

  it("keeps the integrity warning on a broken run that was re-run", async () => {
    const tampered = apiRun({
      status: "completed",
      outcome: "succeeded",
      result: { verdict: "verified" },
      evidence_intact: false,
      retried_by: "1b2c3d4e-0000-4000-8000-000000000000",
    });
    const get = vi.fn().mockResolvedValue(tampered);
    const result = (await getWorkflowRun.run(ctxWith({ getWorkflowRun: get }), {
      workspace_id: "ws_1",
      run_id: tampered.id,
    })) as Record<string, any>;
    expect(result.next).toBe(`${NEXT.evidenceBroken} ${NEXT.superseded}`);
    expect(result).toMatchObject({
      id: tampered.id,
      run_url: tampered.run_url,
      retried_by: tampered.retried_by,
      outcome: "succeeded",
      result: { verdict: "evidence_unverifiable" },
    });
  });

  it("never reports a broken run as verified from start or rerun either", async () => {
    const tampered = apiRun({
      status: "completed",
      outcome: "succeeded",
      result: { verdict: "verified" },
      evidence_intact: false,
    });
    const response = { conversation_id: "c", workflow_run: tampered, warnings: [] };
    const ctx = ctxWith({
      startWorkflowRun: vi.fn().mockResolvedValue(response),
      rerunWorkflowRun: vi.fn().mockResolvedValue(response),
    });
    const requestId = "0f0e0d0c-0b0a-4908-8706-050403020100";
    const started = (await startWorkflow.run(ctx, {
      workspace_id: "ws_1",
      slug: "azure-inventory",
      request_id: requestId,
    })) as Record<string, any>;
    const rerun = (await rerunWorkflow.run(ctx, {
      workspace_id: "ws_1",
      run_id: tampered.id,
      request_id: requestId,
    })) as Record<string, any>;
    for (const result of [started, rerun]) {
      expect(result.next).toBe(NEXT.evidenceBroken);
      expect(result.run).toMatchObject({
        id: tampered.id,
        run_url: tampered.run_url,
        evidence_intact: false,
        outcome: "succeeded",
        result: { verdict: "evidence_unverifiable" },
      });
    }
  });
});

describe("rerun_workflow", () => {
  it("starts the next attempt with the caller's request ID and note, linked to the run it repeats", async () => {
    const runId = apiRun().id;
    const next = apiRun({ id: "2b2c3d4e-0000-4000-8000-000000000002", attempt: 2, retry_of: runId, status: "queued" });
    const rerun = vi.fn().mockResolvedValue({ conversation_id: "c", workflow_run: next, warnings: [] });
    const requestId = "0f0e0d0c-0b0a-4908-8706-050403020100";
    const result = (await rerunWorkflow.run(ctxWith({ rerunWorkflowRun: rerun }), {
      workspace_id: "ws_1",
      run_id: runId,
      request_id: requestId,
      note: "Added versions.tf.",
    })) as Record<string, any>;
    expect(rerun).toHaveBeenCalledWith("ent_1", "ws_1", runId, {
      client_id: requestId,
      note: "Added versions.tf.",
    });
    expect(result.request_id).toBe(requestId);
    expect(result.run).toMatchObject({ attempt: 2, retry_of: runId, retried_by: null, status: "queued" });
    expect(result.next).toBe(NEXT.inProgress);
  });

  it("requires a caller-generated request ID before dispatch", () => {
    const schema = z.object(TOOL_SHAPES.rerun_workflow);
    expect(schema.safeParse({ workspace_id: "ws_1", run_id: apiRun().id }).success).toBe(false);
  });
});

describe("a notify step in a run", () => {
  it("says who it reached and who it couldn't", async () => {
    const { runView } = await import("./workflow-run.js");
    const view = runView(
      apiRun({
        steps: [
          {
            id: "tell_owner",
            label: "Tell the owner",
            kind: "notify",
            status: "passed",
            delivery: { message: "Ready.", notified: ["Ana Ruiz"], opted_out: [], without_access: ["Lee Park"] },
          },
        ],
      })
    );
    expect(view.steps[0]).toMatchObject({ kind: "notify", notified: ["Ana Ruiz"], not_notified: ["Lee Park"] });
  });
});

describe("guidance for how a run ended", () => {
  it("tells the agent what a rejection or a platform failure means, and not to treat either as a failed check", () => {
    expect(runNext(apiRun({ status: "completed", outcome: "rejected", result: { verdict: "rejected" } }))).toBe(
      NEXT.rejected
    );
    expect(runNext(apiRun({ status: "failed", outcome: null, result: { verdict: "failed" } }))).toBe(NEXT.failed);
    expect(NEXT.finished).not.toContain("share result.evidence_url");
  });
});

describe("a start that fails before it answers", () => {
  it("keeps the request ID in the error so a retry can't start a second run", async () => {
    await expect(
      keepRequestId("req-1", async () => {
        throw new Error("The request timed out.");
      })
    ).rejects.toThrow('pass request_id "req-1"');
  });

  it("keeps the request ID after an HTTP timeout", async () => {
    const timeout = new ApiError(408, '{"message":"The request timed out.","code":"request_timeout"}', "/work");
    await expect(keepRequestId("req-1", () => Promise.reject(timeout))).rejects.toMatchObject({
      message: expect.stringContaining('pass request_id "req-1"'),
      cause: timeout,
    });
  });

  it("passes through a definitive refusal", async () => {
    const missing = new ApiError(404, '{"message":"That workflow is unavailable.","code":"workflow_not_found"}', "/work");
    await expect(keepRequestId("req-2", () => Promise.reject(missing))).rejects.toBe(missing);
  });
});
