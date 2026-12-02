/**
 * The workflow run as the MCP tools return it: what the run is doing, what it
 * waits on, and its verified result, without every step's raw record (that is
 * in the run's evidence). `next` says what to tell the user, keyed on what
 * the run is waiting for, because the agent reads it right when it decides
 * whether to poll.
 */

type Run = Record<string, any>;

export const NEXT = {
  inProgress:
    "The run is going. Share run_url with the user and stop: do not poll, sleep, or estimate how " +
    "long it will take. Check once later with get_workflow_run, or when the user asks.",
  approval:
    "A person must approve a step before the run continues. Share review_url with the user and " +
    "say who needs to approve (waiting_for.summary). You can't approve it: approvals happen in " +
    "the app, by someone with approval permission.",
  noApprovers:
    "A step needs approval, but no one other than the person who started the run can approve " +
    "it in this workspace. Tell the user: someone else needs workflow approval permission there, " +
    "or the run should be cancelled in the app.",
  answer:
    "The agent running the workflow asked a question in the run's conversation. Share run_url so " +
    "the user can answer it there; the run continues once they do.",
  capacity:
    "The run is waiting to start its next agent step (waiting_for.summary): the workspace is at " +
    "its limit of agent steps running at once, or workflows are paused. It starts on its own. " +
    "Share run_url and stop: do not poll, and do not start the workflow again.",
  event:
    "The run is waiting for an outside system to report back (waiting_for.summary). Tell the user " +
    "what it's waiting for. Nothing is stuck; check again later or when the user asks.",
  attention:
    "The run paused instead of guessing. Tell the user why (attention.detail) and share run_url: " +
    "once the cause is fixed, the person who started it or an approver retries the step in the app.",
  finished:
    "The run finished. Report result.verdict and result.summary to the user. `verified` means " +
    "every step that ran passed its check; anything else is not a success. Share run_url for the " +
    "full record, and result.evidence_url for how each check was verified.",
  notVerified:
    "The run finished without passing. Report result.summary to the user: it says which step " +
    "didn't pass and what its check saw. Its verdict stands; nothing resumes it. Once what it " +
    "found is fixed (by the user, or by you in their repository and pushed), call rerun_workflow " +
    "with this run's ID to check again as the next attempt. Never re-run without a change: it " +
    "would find the same thing.",
  superseded:
    "This run was re-run: a newer attempt carries on from it (retried_by). Read that one with " +
    "get_workflow_run, and re-run that one if needed, not this one.",
  cancelled: "The run was cancelled. Nothing more will run. Share run_url for what was recorded.",
} as const;

export function runNext(run: Run): string {
  if (run.retried_by) return NEXT.superseded;
  if (run.status === "completed" && run.outcome === "succeeded") return NEXT.finished;
  if (run.status === "completed" || run.status === "failed") return NEXT.notVerified;
  if (run.status === "cancelled") return NEXT.cancelled;
  if (run.status === "needs_attention") return NEXT.attention;
  switch (run.waiting_for?.kind) {
    case "approval":
      return run.waiting_for.approvers_available === false ? NEXT.noApprovers : NEXT.approval;
    case "answer":
      return NEXT.answer;
    case "event":
      return NEXT.event;
    case "capacity":
      return NEXT.capacity;
    case "attention":
      return NEXT.attention;
    default:
      return NEXT.inProgress;
  }
}

/** The run, trimmed to what an agent reports back. */
export function runView(run: Run) {
  const steps: Run[] = Array.isArray(run.steps) ? run.steps : [];
  return {
    id: run.id,
    workflow: run.slug,
    version: run.workflow_version,
    attempt: run.attempt ?? 1,
    retry_of: run.retry_of ?? null,
    retried_by: run.retried_by ?? null,
    status: run.status,
    outcome: run.outcome ?? null,
    summary: run.summary ?? null,
    current_step: run.current_step
      ? { id: run.current_step.id, label: run.current_step.label, status: run.current_step.status }
      : null,
    waiting_for: run.waiting_for ?? null,
    attention: run.attention ?? null,
    steps: steps.map((step) => ({
      id: step.id,
      label: step.label,
      kind: step.kind,
      status: step.status,
      verdict: step.verdict ?? null,
      // A notify step: who it reached, and who it couldn't.
      ...(step.delivery
        ? {
            notified: step.delivery.notified ?? [],
            not_notified: step.delivery.without_access ?? [],
          }
        : {}),
    })),
    result: run.result ?? null,
    inputs: run.inputs,
    external_reference: run.external_reference ?? null,
    run_url: run.run_url ?? null,
    created_at: run.created_at,
    completed_at: run.completed_at ?? null,
  };
}
