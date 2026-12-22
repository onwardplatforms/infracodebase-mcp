import {createHash} from "node:crypto";
import { ApiError } from "../client.js";
import type { ToolContext, ToolDef } from "./helpers.js";

export const REQUESTED_NEXT =
  "These are requests, not exceptions. Nothing changes until a compliance approver approves " +
  "them, and approvers are notified. Tell the user that plainly and do not describe these " +
  "findings as resolved.";

export const GRANTED_NEXT =
  "These exceptions are in force now for the whole workspace, with no further review. The rules " +
  "stop counting against the score until they are revoked or expire, and checks on open pull " +
  "requests are refreshed. Tell the user exactly that.";

export const FAILED_NEXT =
  "Some rules failed; each carries its error. rule_not_overridable means the rule is required " +
  "and can only be fixed, never excepted. rule_not_found means the rule_id isn't one this " +
  "workspace is evaluated against. exception_conflict means someone submitted on the same rule " +
  "at the same moment; retry that rule. exception_not_allowed means the finding's state rules " +
  "it out or the server could not match it to the evidence supplied; read the rule's error. " +
  "If it says several evaluations checked the rule, resubmit with the evaluation_id from the " +
  "findings you showed the user (get_compliance_evaluation with the branch gives the current " +
  "one). If it says the evaluation is still running or has no completed result for the rule, " +
  "wait for it to finish (wait_for_compliance_evaluation) or use a completed evaluation that " +
  "checked the rule, then resubmit. If it says the rule has no finding at the branch head and " +
  "the rule carries no next of its own, the branch moved or the head was never checked: run a " +
  "check on the head and review its findings with the user first.";

/**
 * The server's refusal when the pinned evaluation has no finding for the rule
 * at the branch head (findHeadOverrideOrigin in the app).
 */
const NO_FINDING_IN_SELECTED = "no matching finding in the selected evaluation";

/**
 * For that refusal when the tool pinned the branch's newest check itself: an
 * earlier check at the same head may still cover the rule, so the agent
 * resubmits with that check's evaluation ID rather than running a new one.
 */
export const PIN_MISS_NEXT =
  "The branch's newest completed check didn't cover this rule, so it wasn't accepted against " +
  "that check. Re-read the compliance results for this rule (list_compliance_findings with the " +
  "branch, or with the evaluation_id of the check that covered it) and resubmit this rule with " +
  "the evaluation_id that response shows. If no completed check at the head covered it, run a " +
  "check that covers it and review its finding with the user first.";

/**
 * Errors about the caller or the request as a whole, not the rule: they
 * would fail every remaining rule the same way, so the batch stops.
 */
const CALLER_CODES = new Set([
  "unauthorized",
  "user_context_required",
  "insufficient_scope",
  "cannot_manage_compliance",
  "cannot_approve_compliance",
  "workspace_not_found",
  "workspace_out_of_token_scope",
  "no_workspace_access",
  "not_an_enterprise_member",
]);

function stopsBatch(err: unknown) {
  if (!(err instanceof ApiError)) return true; // network or sign-in failure
  return (
    err.status === 401 ||
    err.status === 429 ||
    err.status >= 500 ||
    (err.code !== undefined && CALLER_CODES.has(err.code))
  );
}

function stoppedNext(code: string | undefined) {
  if (code === "user_context_required") {
    return (
      "Stopped: compliance decisions are recorded under a person's name, and this server is " +
      "connected with an enterprise access token. Ask the user to sign in with " +
      "`npx -y @infracodebase/mcp@latest login`, or use a personal access token, then retry."
    );
  }
  if (code === "cannot_approve_compliance") {
    return (
      "Stopped: the user can't grant exceptions on this workspace. Offer to submit the same " +
      "exceptions as requests instead (leave grant unset)."
    );
  }
  return (
    "Stopped: this error isn't about a specific rule, so the remaining rules were not " +
    "attempted. Resolve it, then resubmit the rules listed in not_attempted."
  );
}

/**
 * The branch's current evaluation, or undefined when it has none yet; the
 * server then refuses each rule with a message saying to check the head.
 */
async function currentEvaluationId(
  ctx: ToolContext,
  enterpriseId: string,
  workspaceId: string,
  branch: string
) {
  try {
    const evaluation = (await ctx.client.getComplianceEvaluation(
      enterpriseId,
      workspaceId,
      undefined,
      branch
    )) as { id?: unknown; status?: unknown } | null;
    return evaluation?.status === "completed" && typeof evaluation.id === "string"
      ? evaluation.id
      : undefined;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return undefined;
    throw err;
  }
}

interface ExceptionInput {
  rule_id: string;
  type: "risk_acceptance" | "not_applicable";
  justification: string;
  expires_in_days?: number;
}

/**
 * Request exceptions for a batch of rules, or grant them when the user has
 * explicitly said to grant. One API call per rule, in order, so one bad rule
 * doesn't sink the rest. An error about the caller rather than the rule
 * stops the batch instead of repeating for every rule.
 */
export const submitComplianceExceptions: ToolDef = {
  name: "submit_compliance_exceptions",
  async run(ctx, a) {
    const enterpriseId = await ctx.getEnterpriseForWorkspace(a.workspace_id, a.enterprise_id);
    let branch = a.branch;
    if (!branch && !a.evaluation_id) {
      const repo = await ctx.getWorkspaceRepo(a.workspace_id, enterpriseId);
      if (repo) {
        branch = (await ctx.resolveBranch(undefined, { repo })).branch;
        if (!branch) {
          throw new Error(
            "No exceptions were submitted because the workspace branch could not be identified. " +
              "Pass the branch name or the evaluation ID from the findings you reviewed."
          );
        }
      }
    }
    // A named branch is strict on the server: when several completed checks
    // at its head cover a rule (a scoped re-run copies every finding forward)
    // it refuses without an evaluation ID. Pin the branch's current
    // evaluation, the newest completed one at its head, which is what the
    // findings tools show and what the in-app agent uses.
    const evaluationId: string | undefined =
      a.evaluation_id ?? (branch ? await currentEvaluationId(ctx, enterpriseId, a.workspace_id, branch) : undefined);
    const pinInferred = !a.evaluation_id && evaluationId !== undefined;
    const mode = a.grant ? "grant" : "request";
    const entries = a.exceptions as ExceptionInput[];

    const requested: unknown[] = [];
    const granted: unknown[] = [];
    const failed: Array<{ rule_id: string; code?: string; error: string; next?: string }> = [];

    for (const [i, e] of entries.entries()) {
      try {
        const result = await ctx.client.submitComplianceException(enterpriseId, a.workspace_id, {
          ...(a.request_id && {request_id:createHash("sha256").update(JSON.stringify([a.request_id,i])).digest("hex")}),
          rule_id: e.rule_id,
          type: e.type,
          justification: e.justification,
          expires_in_days: e.expires_in_days,
          evaluation_id: evaluationId,
          ...(branch ? { branch } : {}),
          mode,
        });
        (result.state === "active" ? granted : requested).push(result);
      } catch (err) {
        const code = err instanceof ApiError ? err.code : undefined;
        const error = err instanceof Error ? err.message : String(err);
        if (stopsBatch(err)) {
          // Nothing to report but this error: surface it as a plain tool error.
          if (requested.length === 0 && granted.length === 0 && failed.length === 0) throw err;
          return {
            requested,
            granted,
            failed,
            stopped: { code, error },
            not_attempted: entries.slice(i).map((x) => x.rule_id),
            next: [
              requested.length ? REQUESTED_NEXT : null,
              granted.length ? GRANTED_NEXT : null,
              failed.length ? FAILED_NEXT : null,
              stoppedNext(code),
            ]
              .filter(Boolean)
              .join(" "),
          };
        }
        const pinMiss =
          pinInferred && code === "exception_not_allowed" && error.includes(NO_FINDING_IN_SELECTED);
        failed.push({ rule_id: e.rule_id, code, error, ...(pinMiss ? { next: PIN_MISS_NEXT } : {}) });
      }
    }

    const next = [
      requested.length ? REQUESTED_NEXT : null,
      granted.length ? GRANTED_NEXT : null,
      failed.length ? FAILED_NEXT : null,
    ]
      .filter(Boolean)
      .join(" ");
    return { requested, granted, failed, next };
  },
};
