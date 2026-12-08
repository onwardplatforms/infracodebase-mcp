import { ApiError } from "../client.js";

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
    "A step needs approval, but when it started waiting no one other than the person who started " +
    "the run could approve it. Tell the user: if the step names approvers, someone needs to be " +
    "added to one of its teams (or to the workspace); otherwise someone else needs workflow " +
    "approval permission there. The run can also be cancelled in the app.",
  answer:
    "The agent running the workflow asked a question in the run's conversation. Share run_url so " +
    "the user can answer it there; the run continues once they do.",
  queued:
    "The run's next agent step is queued for a free agent slot (waiting_for.summary). It starts " +
    "on its own. Share run_url and stop: do not poll, and do not start the workflow again.",
  event:
    "The run is waiting for an outside system to report back (waiting_for.summary). Tell the user " +
    "what it's waiting for. Nothing is stuck; check again later or when the user asks.",
  waiting:
    "The run is waiting (waiting_for.summary). Tell the user what it's waiting for and share " +
    "run_url. Do not poll; check once later with get_workflow_run, or when the user asks.",
  interrupted:
    "An agent step was cut off before it reported a result (attention.detail), so it may already " +
    "have made some of its changes. Tell the user and share run_url. Don't start or re-run the " +
    "workflow: a person (whoever started the run, or an approver) checks what the step changed, " +
    "then retries the step in the app.",
  evidenceBroken:
    "The run's recorded history failed its integrity check (evidence_intact is false), so its " +
    "status and result can't be relied on (result.verdict is evidence_unverifiable). Tell the " +
    "user, never report it as verified, and share run_url so someone can look into it.",
  attention:
    "The run paused instead of guessing. Tell the user why (attention.detail) and share run_url. " +
    "If attention.reason can be resumed, the person who started it or an approver retries the " +
    "step in the app once the cause is fixed; otherwise the run can only be cancelled there.",
  finished:
    "The run finished. Report result.verdict and result.summary to the user. `verified` means " +
    "every step that ran passed its check; anything else is not a success. Share run_url: it " +
    "shows the full record and how each check was verified. (result.evidence_url is an API URL " +
    "for you, not a link for the user.)",
  rejected:
    "An approver rejected the run, so it ended. Tell the user who rejected it and their note " +
    "(result.approvals). A re-run asks again with the same inputs: offer rerun_workflow only if " +
    "the user wants the same request reconsidered, otherwise start the workflow again with what " +
    "should change.",
  failed:
    "The run stopped on a problem in the platform, not a check. Tell the user it failed " +
    "(result.summary) and share run_url. Don't re-run it in a loop; once the user asks, " +
    "rerun_workflow tries again as the next attempt.",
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
  // Integrity first: a broken run that was re-run still carries the warning.
  if (run.evidence_intact === false) {
    return run.retried_by ? `${NEXT.evidenceBroken} ${NEXT.superseded}` : NEXT.evidenceBroken;
  }
  if (run.retried_by) return NEXT.superseded;
  if (run.status === "completed" && run.outcome === "succeeded") return NEXT.finished;
  if (run.result?.verdict === "rejected" || run.outcome === "rejected") return NEXT.rejected;
  if (run.status === "failed" || run.result?.verdict === "failed") return NEXT.failed;
  if (run.status === "completed") return NEXT.notVerified;
  if (run.status === "cancelled") return NEXT.cancelled;
  if (run.status === "needs_attention") return attentionNext(run);
  switch (run.waiting_for?.kind) {
    case "approval":
      return run.waiting_for.approvers_available === false ? NEXT.noApprovers : NEXT.approval;
    case "answer":
      return NEXT.answer;
    case "event":
      return NEXT.event;
    case "queued":
      return NEXT.queued;
    case "attention":
      return attentionNext(run);
    case "start":
    case "agent":
    case undefined:
      return NEXT.inProgress;
    default:
      // A kind added after this release: relay its summary rather than guess.
      return NEXT.waiting;
  }
}

function attentionNext(run: Run): string {
  return run.attention?.reason === "agent_interrupted" ? NEXT.interrupted : NEXT.attention;
}

/**
 * The run, trimmed to what an agent reports back. A run whose evidence failed
 * its integrity check keeps its outcome, ID and link for investigation, but
 * its verdict reads `evidence_unverifiable` and its summary and step verdicts
 * are withheld: a `verified` the record can't back must never reach the agent.
 */
export function runView(run: Run) {
  const steps: Run[] = Array.isArray(run.steps) ? run.steps : [];
  const evidenceBroken = run.evidence_intact === false;
  return {
    id: run.id,
    workflow: run.slug,
    version: run.workflow_version,
    attempt: run.attempt ?? 1,
    retry_of: run.retry_of ?? null,
    retried_by: run.retried_by ?? null,
    status: run.status,
    outcome: run.outcome ?? null,
    summary: evidenceBroken ? null : (run.summary ?? null),
    current_step: run.current_step
      ? { id: run.current_step.id, label: run.current_step.label, status: run.current_step.status }
      : null,
    waiting_for: run.waiting_for ?? null,
    attention: run.attention ?? null,
    attention_reason: run.attention?.reason ?? null,
    steps: steps.map((step) => ({
      id: step.id,
      label: step.label,
      kind: step.kind,
      status: step.status,
      verdict: evidenceBroken ? null : (step.verdict ?? null),
      // A notify step: who it reached, and who it couldn't.
      ...(step.delivery
        ? {
            notified: step.delivery.notified ?? [],
            not_notified: step.delivery.without_access ?? [],
          }
        : {}),
      ...(step.queued ? { queued: true } : {}),
    })),
    result: evidenceBroken
      ? { ...run.result, verdict: "evidence_unverifiable" }
      : (run.result ?? null),
    inputs: run.inputs,
    external_reference: run.external_reference ?? null,
    evidence_intact: run.evidence_intact ?? null,
    run_url: run.run_url ?? null,
    created_at: run.created_at,
    completed_at: run.completed_at ?? null,
  };
}

/**
 * Make a start's request ID survive its failure. A timeout or a server error
 * may have started the run anyway; retrying with the same ID returns it
 * instead of starting a second one, so the agent must be told the ID.
 */
export async function keepRequestId<T>(requestId: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (
      error instanceof ApiError &&
      error.status >= 400 &&
      error.status < 500 &&
      error.status !== 408 &&
      error.status !== 429
    ) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `${message}\nIf you retry, pass request_id "${requestId}" so it can't start a second run.`,
      { cause: error }
    );
  }
}
