/**
 * Tool input schemas (as Zod raw shapes), descriptions, and annotations.
 *
 * McpServer.registerTool takes a raw shape, auto-generates the JSON Schema shown
 * to clients, and validates arguments before the handler runs - so these shapes
 * are the single source of truth for both validation and the tools/list output.
 *
 * Descriptions are budgeted (see DESCRIPTION_BUDGET): clients truncate what the
 * model sees, so anything the agent must act on belongs in the tool's response
 * (`message`, `next`, `decisions_needed`), not at the end of a long description.
 */

import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { WORKSPACE_PAGE_LIMIT } from "../client.js";

/**
 * Mirrors the API's `iac_tool` enum exactly. Helm is deliberately absent: the
 * API rejects it (HTTP 400), and Helm charts fall under the kubernetes
 * guidelines.
 */
const IAC_TOOLS = ["terraform", "pulumi", "cloudformation", "bicep", "kubernetes", "ansible"] as const;

const COMPLIANCE_STATUSES = [
  "pass",
  "fail",
  "not_applicable",
  "inconclusive",
  "not_code_verifiable",
] as const;

const EXCEPTION_TYPES = ["risk_acceptance", "not_applicable"] as const;

const WORKSPACE_KINDS = ["STANDARD", "TEMPLATE", "MODULE"] as const;

const DETAIL_LEVELS = ["full", "summary", "concise"] as const;

/** Most findings list_compliance_findings returns unless `limit` says otherwise. */
export const FINDINGS_DEFAULT_LIMIT = 100;
export const FINDINGS_MAX_LIMIT = 1000;

const detail = (omits: string) =>
  z
    .enum(DETAIL_LEVELS)
    .describe(
      `full returns every field. concise (also called summary) omits ${omits}, so a large response ` +
        "fits in context; use it to survey, then ask for full on what matters."
    )
    .optional();

/**
 * Longest description a client is known to show in full. Claude Code cuts a
 * tool description at 4,096 characters when the tool loads upfront, and at
 * 16,384 when it loads through tool search (v2.1.296 and later; before that
 * the cut was 2,048 for every tool, and the old trigger_compliance_evaluation
 * text at 2,996 lost its whole "share the url, do not poll" block). Budget for
 * the shorter limit, since a tool loads upfront whenever it is not deferred.
 */
export const DESCRIPTION_BUDGET = 3800;

const idList = (desc: string) => z.array(z.string().min(1)).describe(desc).optional();

const iacTool = z
  .enum(IAC_TOOLS)
  .describe("Optional IaC tool to include tool-specific coding guidelines for.")
  .optional();

/**
 * enterprise_id on a read tool that lists one enterprise's resources. Optional
 * in the schema: when omitted, INFRACODEBASE_ENTERPRISE_ID, the enterprise
 * chosen at sign-in, or the caller's only enterprise is used, and the call fails
 * with how to choose one when none of those applies. Tools that write keep a required enterprise_id.
 */
const chosenEnterpriseFields = new WeakSet<z.ZodType>();
function chosenEnterpriseId(description: string) {
  const field = z
    .string()
    .min(1)
    .optional()
    .describe(`${description} Defaults to the enterprise chosen at sign-in, or your only enterprise.`);
  chosenEnterpriseFields.add(field);
  return field;
}

/** Whether a tool's enterprise_id falls back to the chosen enterprise. */
export function usesChosenEnterprise(shape: Record<string, z.ZodType>): boolean {
  const field = shape.enterprise_id;
  return field !== undefined && chosenEnterpriseFields.has(field);
}

// Optional enterprise_id hint, shared by every workspace-scoped tool to skip the
// automatic workspace→enterprise lookup scan.
const enterpriseHint = {
  enterprise_id: z
    .string()
    .min(1)
    .describe("Optional. The workspace's enterprise ID; provide it to skip the automatic lookup.")
    .optional(),
};

const moduleInventoryPage = {
  ...enterpriseHint,
  limit: z.number().int().min(1).max(100).optional().describe("References per page, 1-100. Default 50."),
  cursor: z.string().min(1).max(2000).optional().describe("Opaque next_cursor from the previous page. Keep the same target and filters."),
  status: z.enum(["all", "updates", "current", "unassessed"]).optional().describe("Default all. Freshness only, not upgrade compatibility."),
  query: z.string().max(200).optional().describe("Search module or consumer names, versions, source addresses and paths."),
};

const repoPath = (suffix: string) =>
  z
    .string()
    .min(1)
    .describe(
      `Full provider path of the repo${suffix}, exactly as returned by list_vcs_repos ` +
        "(GitLab subgroups included, e.g. 'group/sub/project')."
    );

const branchToLink = z
  .string()
  .min(1)
  .describe(
    "Branch to link, e.g. 'main'. Must already exist on the remote — a freshly " +
      "created, empty repo has no branches, so seed an initial commit and push it first " +
      "or the link fails."
  );

const workflowRequestId = z.string().uuid().describe("Generate a UUID before the first call. Keep it and reuse it for every retry of the same request.");

export const TOOL_SHAPES = {
  list_enterprises: {limit:z.number().int().min(1).max(100).optional(),cursor:z.string().min(1).optional().describe("Use next_cursor from the preceding membership page.")},

  list_workspaces: {
    archived:z.boolean().optional().describe("List archived workspaces instead of active ones."),
    cursor: z.string().min(1).optional().describe("The next_cursor from a previous workspace page."),
    enterprise_id: chosenEnterpriseId("Enterprise ID from list_enterprises."),
    slug: z
      .string()
      .min(1)
      .describe(
        "Return only the workspace with this slug. The way to reach a workspace a full page did not show."
      )
      .optional(),
    limit: z
      .number()
      .int()
      .min(1)
      .max(WORKSPACE_PAGE_LIMIT)
      .describe(
        `Page size, 1 to ${WORKSPACE_PAGE_LIMIT} (the default).`
      )
      .optional(),
    kinds: z
      .array(z.enum(WORKSPACE_KINDS))
      .describe(
        "Workspace kinds to include. Defaults to STANDARD only if omitted — template and " +
          "module workspaces are excluded unless explicitly requested here. Pass all three " +
          "to see the full set, e.g. when reconciling against an enterprise's workspace_count " +
          "(which counts STANDARD workspaces only, same default as this tool)."
      )
      .optional(),
  },

  get_workspace_context: {
    workspace_id: z
      .string()
      .min(1)
      .describe("Workspace ID, if already known (from search or a setup result).")
      .optional(),
    workspace: z
      .string()
      .min(1)
      .max(200)
      .describe(
        "A workspace name, when there is no repository to detect and no workspace_id, as in a chat with no checkout."
      )
      .optional(),
    include: z
      .array(z.enum(["eval_spec"]))
      .optional()
      .describe("eval_spec adds the instructions for running compliance checks yourself."),
    repo_url: z
      .string()
      .min(1)
      .describe(
        "Git remote URL of the repo (e.g. https://github.com/owner/name or owner/name). " +
          "Omit both this and workspace_id to auto-detect the repo from the client's workspace " +
          "root or the server's working directory."
      )
      .optional(),
    iac_tool: iacTool,
    branch: z
      .string()
      .min(1)
      .describe(
        "Branch to read rulesets and compliance state for. On a feature branch the answer is that " +
          "branch's latest completed check, which under automatic discovery evaluates more rulesets " +
          "than the workspace's settings list. Omit to use the checked-out branch of a checkout of " +
          "this repo (reported as resolved_branch, or branch_detection says why none was used)."
      )
      .optional(),
    enterprise_id: z
      .string()
      .min(1)
      .describe(
        "Optional. The enterprise to draft for when the repo is unlinked and you belong to several " +
          "(after a needs_enterprise result), or the workspace's enterprise to skip a lookup."
      )
      .optional(),
    ruleset_ids: idList(
      "Unlinked repos only: the optional ruleset ids chosen from available_rulesets (an empty " +
        "list selects none). Resolves selection_required without a separate get_build_rules call."
    ),
  },

  get_build_rules: {
    enterprise_id: z
      .string()
      .min(1)
      .describe("The setup.enterprise_id from an unlinked get_workspace_context result."),
    ruleset_ids: idList(
      "Optional ruleset ids chosen from that result's available_rulesets. Omit or pass an empty " +
        "list to select none; required rulesets are never listed here because they are already " +
        "in the context."
    ),
  },

  get_ruleset_details: {
    workspace_id: z.string().min(1).optional().describe("Workspace to resolve the enterprise from. Supply this or enterprise_id."),
    ruleset_id: z.string().min(1).describe("Ruleset ID, from get_workspace_context."),
    detail: detail("each rule's content (the full markdown body)"),
    ...enterpriseHint,
  },

  list_workspace_rulesets: {
    cursor:z.string().min(1).optional(),
    limit:z.number().int().min(1).max(100).optional(),
    tag:z.string().optional(),
    workspace_id: z.string().min(1).describe("Workspace ID."),
    branch: z
      .string()
      .min(1)
      .describe(
        "Mark each ruleset with evaluated_on_branch from this branch's latest completed check. " +
          "Omit to use the checked-out branch of a checkout of this workspace's repo (reported as " +
          "resolved_branch, or branch_detection says why none was used)."
      )
      .optional(),
    ...enterpriseHint,
  },

  get_compliance_evaluation: {
    workspace_id: z.string().min(1).describe("Workspace ID."),
    ref: z
      .string()
      .min(1)
      .describe("Evaluation id or commit SHA. Omit for the latest evaluation.")
      .optional(),
    branch: z
      .string()
      .min(1)
      .describe(
        "Scope 'latest' to this branch (ignored if ref is given). A branch with no completed " +
          "check returns found: false; no other branch is substituted. Omit to use the checked-out " +
          "branch of a checkout of this workspace's repo (reported as resolved_branch); only when " +
          "none is detected does the server fall back to the default branch, then any branch. " +
          "Reflects the last evaluation of a PUSHED commit on this branch — it will not show local, " +
          "uncommitted, or unpushed changes."
      )
      .optional(),
    ...enterpriseHint,
  },

  wait_for_compliance_evaluation: {
    workspace_id: z.string().min(1).describe("Workspace ID."),
    ref: z
      .string()
      .min(1)
      .describe(
        "Evaluation id (from trigger_compliance_evaluation) or commit SHA to wait for. Omit to " +
          "wait for the latest evaluation on the branch."
      )
      .optional(),
    branch: z
      .string()
      .min(1)
      .describe(
        "With no ref, the branch whose latest evaluation to wait for. Omit to use the checked-out " +
          "branch of a checkout of this workspace's repo."
      )
      .optional(),
    max_wait_minutes: z
      .number()
      .int()
      .min(1)
      .max(25)
      .describe(
        "Longest to wait before returning the still-running evaluation. Default and maximum 25."
      )
      .optional(),
    ...enterpriseHint,
  },

  trigger_compliance_evaluation: {
    request_id: z.string().min(1).max(255).regex(/^[!-~]+$/).describe("Choose this ID before starting and reuse it when retrying the same evaluation.").optional(),
    expected_commit_sha: z.string().regex(/^[0-9a-f]{40}$/i).optional(),
    workspace_id: z.string().min(1).describe("Workspace ID."),
    ref: z
      .string()
      .min(1)
      .describe(
        "The branch name you just pushed (e.g. 'main'). Resolves that branch's current remote " +
          "commit and records the branch on the run. Do not omit it (that evaluates the " +
          "workspace's interactive checkout, which can lag a fresh push) and do not pass a bare " +
          "commit SHA (it records no branch, shown as 'branch unknown' in the product)."
      )
      .optional(),
    ruleset_id: z
      .string()
      .min(1)
      .describe("Scope the run to a single ruleset. Omit for a full evaluation.")
      .optional(),
    rule_id: z
      .string()
      .min(1)
      .describe("Scope the run to a single rule. Mutually exclusive with rule_ids.")
      .optional(),
    rule_ids: idList(
      "Scope the run to a batch of specific rules, e.g. the rules just fixed. " +
        "Mutually exclusive with rule_id."
    ),
    ...enterpriseHint,
  },

  list_compliance_findings: {
    workspace_id: z.string().min(1).describe("Workspace ID."),
    ref: z.string().min(1).describe("Evaluation id or commit SHA. Optional.").optional(),
    status: z
      .enum(COMPLIANCE_STATUSES)
      .describe("Filter findings by their compliance status.")
      .optional(),
    ruleset_id: z.string().min(1).describe("Only findings from this ruleset.").optional(),
    limit: z
      .number()
      .int()
      .min(1)
      .max(FINDINGS_MAX_LIMIT)
      .describe(
        `Most findings to return (default ${FINDINGS_DEFAULT_LIMIT}). When more exist the ` +
          "response says so: narrow with status or ruleset_id, or raise this."
      )
      .optional(),
    detail: detail("each finding's justification, evidence, and delta_justification"),
    ...enterpriseHint,
  },

  list_compliance_exceptions: {
    limit:z.number().int().min(1).max(100).optional(),cursor:z.string().max(512).optional(),
    workspace_id: z.string().min(1).describe("Workspace ID."),
    ...enterpriseHint,
  },

  submit_compliance_exceptions: {
    request_id:z.string().min(1).max(255).regex(/^[!-~]+$/).optional().describe("Choose this ID before submitting. Retry the same ordered batch with this ID to recover the original decisions."),
    workspace_id: z.string().min(1).describe("Workspace ID."),
    exceptions: z
      .array(
        z.object({
          rule_id: z.string().min(1).describe("Rule ID from list_compliance_findings."),
          type: z
            .enum(EXCEPTION_TYPES)
            .describe(
              "risk_acceptance: the rule is genuinely violated and the user accepts the risk. " +
                "not_applicable: the rule doesn't apply at this level, e.g. a control set per " +
                "subscription or tenant rather than in this code."
            ),
          justification: z
            .string()
            .min(1)
            .max(2000)
            .describe(
              "Why this rule can't or shouldn't be fixed here. Reviewers read it, so name the " +
                "specific constraint or design decision, not a generic reason."
            ),
          expires_in_days: z
            .number()
            .int()
            .min(1)
            .max(365) // the server's MAX_OVERRIDE_EXPIRY_DAYS
            .describe("Days until it expires. Omit for an exception that never expires (the default).")
            .optional(),
        })
      )
      .min(1)
      .describe("One entry per rule."),
    grant: z
      .boolean()
      .describe(
        "Leave unset to request review (the default, for every user). Set true only when the user " +
          "has explicitly said to grant: the exceptions take effect immediately with no review, and " +
          "it fails unless the user holds compliance approve permission."
      )
      .optional(),
    branch: z
      .string()
      .min(1)
      .max(255)
      .optional()
      .describe(
        "The branch whose findings you reviewed, by name (not a tag or commit SHA). Each exception " +
          "must match a completed finding on its current head. Defaults to the local checkout's branch."
      ),
    evaluation_id: z
      .string()
      .min(1)
      .describe(
        "The evaluation_id from the list_compliance_findings response the rules came from, so each " +
          "exception is judged against that finding. Without it, the branch's current evaluation (the " +
          "newest completed check at its head) is used."
      )
      .optional(),
    ...enterpriseHint,
  },

  approve_compliance_exception: {
    workspace_id: z.string().min(1).describe("Workspace ID."),
    rule_id: z.string().min(1).describe("Rule ID of the open request."),
    ...enterpriseHint,
  },

  reject_compliance_exception: {
    workspace_id: z.string().min(1).describe("Workspace ID."),
    rule_id: z.string().min(1).describe("Rule ID of the open request."),
    reason: z
      .string()
      .min(1)
      .max(2000)
      .describe("Why the request is rejected. The requester sees this."),
    ...enterpriseHint,
  },

  revoke_compliance_exception: {
    workspace_id: z.string().min(1).describe("Workspace ID."),
    rule_id: z.string().min(1).describe("Rule ID of the exception to end."),
    ...enterpriseHint,
  },

  get_compliance_eval_spec: {
    workspace_id: z.string().min(1).describe("Workspace ID."),
    ...enterpriseHint,
  },

  list_enterprise_resources: {
    enterprise_id: chosenEnterpriseId("Enterprise ID."),
  },

  list_modules: {
    limit:z.number().int().min(1).max(100).optional(),
    cursor:z.string().optional().describe("Continuation from this catalog. Follow it to see additional modules."),
    module_id:z.string().uuid().optional(),
    enterprise_id: chosenEnterpriseId("Enterprise ID from list_enterprises."),
  },

  list_workspace_modules: {...moduleInventoryPage, workspace_id: z.string().min(1).describe("Workspace ID from get_workspace_context or list_workspaces.")},
  list_module_consumers: {...moduleInventoryPage, module_id: z.string().min(1).describe("Module workspace ID returned by list_modules.")},

  list_vcs_connections: {
    cursor:z.string().optional(),
    limit:z.number().int().min(1).max(100).optional(),
    enterprise_id: chosenEnterpriseId("Enterprise ID."),
    provider: z
      .string()
      .min(1)
      .describe("Optional provider key to filter by (e.g. 'github', 'gitlab').")
      .optional(),
  },

  list_vcs_repos: {
    cursor:z.string().optional(),
    limit:z.number().int().min(1).max(100).optional(),
    enterprise_id: chosenEnterpriseId("Enterprise ID."),
    connection_id: z.string().min(1).describe("Connection ID from list_vcs_connections."),
    search: z.string().describe("Optional search query to filter repos by name.").optional(),
  },

  plan_workspace_setup: {
    repo_url: z
      .string()
      .min(1)
      .describe(
        "Git remote URL or owner/name of the repo to set up. Omit to auto-detect it from the " +
          "client's workspace root or the server's working directory."
      )
      .optional(),
    enterprise_id: z
      .string()
      .min(1)
      .describe(
        "Optional. Only consider this enterprise (use after a needs_decision or target decision)."
      )
      .optional(),
    connection_id: z
      .string()
      .min(1)
      .describe(
        "Optional. Only consider this version-control connection (use after a needs_decision or " +
          "target decision)."
      )
      .optional(),
    repo_name: z
      .string()
      .min(1)
      .describe(
        "Optional. The name for a repository that does not exist yet (no git remote here, or " +
          "repo_not_found). Lets the plan propose creating it instead of asking for the name."
      )
      .optional(),
  },

  setup_workspace: {
    plan_id: z
      .string()
      .regex(/^plan_[0-9a-f-]{36}$/)
      .optional()
      .describe("The plan_id plan_workspace_setup returned. With it, pass only changes; the plan supplies the rest."),
    changes: z
      .object({
        workspace_name: z.string().min(1).max(200).optional(),
        description: z.string().optional(),
        ruleset_ids: z.array(z.string().min(1)).optional(),
        existing_workspace_id: z.string().min(1).optional(),
        repo_name: z.string().min(1).optional(),
        visibility: z.string().min(1).optional(),
        project: z.string().min(1).optional(),
        branch: z.string().min(1).optional(),
      })
      .strict()
      .optional()
      .describe("The person's answers to the plan's decisions. Everything else comes from the plan."),
    request_id: z.string().min(1).max(255).regex(/^[!-~]+$/).optional().describe("Choose this ID before creating a workspace. Reuse it for the same workspace creation. It only covers the workspace, including linking an existing repository."),
    enterprise_id: z.string().min(1).optional().describe("Enterprise ID from the plan. Not needed with plan_id."),
    connection_id: z.string().min(1).optional().describe("Version-control connection ID from the plan. Not needed with plan_id."),
    repo_path: repoPath(" from the plan (repo.path). Omit with create_repo").optional(),
    branch: z
      .string()
      .min(1)
      .describe(
        "Branch to link: the plan's repo.default_branch unless the user chose another. " +
          "Must already exist on the remote. Omit with create_repo: the new repository's " +
          "default branch is linked."
      )
      .optional(),
    create_repo: z
      .boolean()
      .describe(
        "Create the repository first, on the connection's provider, as the user with their own " +
          "connected account (never the enterprise connection), then link it. Only when the plan's " +
          "target has repository_creation `available`; the server refuses any other status " +
          "(unsupported provider, missing permission, read-only token, enterprise token, " +
          "unconnected account) and says what to do instead. Requires repo_name; omit repo_path " +
          "and branch."
      )
      .optional(),
    repo_name: z
      .string()
      .min(1)
      .describe("With create_repo: the name of the repository to create (a name, not a path).")
      .optional(),
    repo_description: z
      .string()
      .describe("With create_repo: optional description for the new repository.")
      .optional(),
    project: z
      .string()
      .min(1)
      .describe(
        "With create_repo on Azure DevOps: the project to create the repository in, by name. " +
          "Ask for a project on an organization-wide connection. A project-pinned connection uses its pinned project."
      )
      .optional(),
    visibility: z
      .enum(["private", "internal", "public"])
      .describe(
        "With create_repo: the repository's visibility, one of the target's allowed_visibilities. " +
          "Defaults to private."
      )
      .optional(),
    workspace_name: z
      .string()
      .min(1)
      .describe("Name for the new workspace. Required unless existing_workspace_id is given.")
      .optional(),
    description: z.string().describe("Optional description for a new workspace.").optional(),
    ruleset_ids: idList(
      "Ruleset IDs to attach: the plan's required ids plus any optional ones the user chose."
    ),
    existing_workspace_id: z
      .string()
      .min(1)
      .describe(
        "Link the repo to this existing unlinked workspace (from the plan's " +
          "existing_unlinked_workspaces) instead of creating a new one."
      )
      .optional(),
    iac_tool: iacTool,
  },

  create_workspace: {
    request_id: z.string().min(1).max(255).regex(/^[!-~]+$/).optional().describe("Choose this ID before creating a workspace. Reuse it for the same workspace creation. It only covers the workspace, including linking an existing repository."),
    enterprise_id: z.string().min(1).describe("Enterprise ID."),
    name: z.string().min(1).describe("Workspace name."),
    description: z.string().describe("Optional description.").optional(),
    ruleset_ids: idList("Ruleset IDs to attach."),
    mcp_server_ids: idList("MCP server IDs to attach."),
    workflow_ids: idList("Workflow IDs to attach."),
    connection_id: z
      .string()
      .min(1)
      .describe("Version-control connection ID from list_vcs_connections (if linking a repo).")
      .optional(),
    repo_path: repoPath(" to link").optional(),
    branch: branchToLink.optional(),
  },

  link_workspace_to_repo: {
    workspace_id: z.string().min(1).describe("Workspace ID."),
    connection_id: z
      .string()
      .min(1)
      .describe("Version-control connection ID from list_vcs_connections."),
    repo_path: repoPath(""),
    branch: branchToLink,
    etag: z.string().optional().describe("ETag from the repository you reviewed. Required to replace an existing link."),
    ...enterpriseHint,
  },

  update_workspace_resources: {
    workspace_id: z.string().min(1).describe("Workspace ID."),
    add_ruleset_ids: idList("Add rulesets."),
    remove_ruleset_ids: idList("Remove rulesets."),
    add_mcp_server_ids: idList("Add MCP servers."),
    remove_mcp_server_ids: idList("Remove MCP servers."),
    add_workflow_ids: idList("Add workflows."),
    remove_workflow_ids: idList("Remove workflows."),
    ...enterpriseHint,
  },

  list_workflows: {
    cursor:z.string().min(1).optional(),
    limit:z.number().int().min(1).max(100).optional(),
    workspace_id: z.string().min(1).describe("Workspace ID."),
    ...enterpriseHint,
  },

  start_workflow: {
    workspace_id: z.string().min(1).describe("Workspace ID."),
    slug: z.string().min(1).max(200).describe("The workflow's slug, from list_workflows."),
    inputs: z
      .record(z.string(), z.unknown())
      .describe(
        "The workflow's inputs by key, typed as list_workflows describes them. Include every " +
          "required one; the server checks each value before the run starts."
      )
      .optional(),
    request_id: workflowRequestId,
    external_reference: z
      .record(z.string(), z.string())
      .describe(
        "Optional IDs from the system that asked for the run, such as a ticket number, kept " +
          "with the run."
      )
      .optional(),
    ...enterpriseHint,
  },

  get_workflow_run: {
    wait:z.number().int().min(0).max(30).optional(),
    workspace_id: z.string().min(1).describe("Workspace ID."),
    run_id: z.string().uuid().describe("The run's ID, from start_workflow."),
    ...enterpriseHint,
  },

  rerun_workflow: {
    workspace_id: z.string().min(1).describe("Workspace ID."),
    run_id: z
      .string()
      .uuid()
      .describe("The finished run to start again. It must be the latest attempt (no retried_by)."),
    request_id: workflowRequestId,
    note: z
      .string()
      .max(2000)
      .describe("What changed since the last attempt, in a sentence. Shown with the new run.")
      .optional(),
    ...enterpriseHint,
  },
} as const;

export type ToolName = keyof typeof TOOL_SHAPES;

export const TOOL_DESCRIPTIONS: Record<ToolName, string> = {
  list_workspace_modules: "Read stored module references on a workspace's default branch. Returns call sites, declared and latest stable versions, freshness, and scan metadata. Follow next_cursor, including on empty filtered pages. Never starts scans, compliance, installs or upgrades. Missing, stale or incomplete scans do not prove absence. Local sources have no independent version pin. Latest stable does not establish compatibility.",
  list_module_consumers: "Read stored references to an approved module from accessible consumer workspaces. Pass a module workspace ID from list_modules. Returns versions, freshness, call sites and per-consumer scan metadata. Follow next_cursor, including on empty filtered pages. This observed inventory is not an exhaustive search of every repository. Never starts scans, compliance, installs or upgrades.",
  list_enterprises:
    "List enterprises the caller belongs to. Use this to find an enterprise_id for list_workspaces. Each row's workspace_count only counts STANDARD-kind workspaces — pass kinds: ['STANDARD','TEMPLATE','MODULE'] on list_workspaces if that number doesn't match what you see there.",
  list_workspaces:
    "List workspaces you have access to in an enterprise. Each workspace includes its linked repo if any. Use this to find workspace IDs. Defaults to STANDARD-kind workspaces only — pass kinds to include template and/or module workspaces too. One call returns at most 100 rows and returns next_cursor when another page is available. Older instances omit the cursor; use slug to look up a specific workspace there.",
  get_workspace_context:
    "Start here before writing or changing any IaC. Returns workspace identity, applicable rulesets, coding guidelines, latest compliance state, and a module catalog summary. Call it with no arguments to auto-detect the repo from the client's workspace root or the server's working directory (the result then carries resolved_repo_url and resolved_from), or pass repo_url (the git remote) or workspace_id. `status` is one of: linked (context returned), unlinked (no workspace governs this repo, but the enterprise's drafting context is returned: when can_generate is true write against `rulesets` and `coding_guidelines` and offer plan_workspace_setup so pushes get checked; when selection_required is true follow `message` first), needs_enterprise (ask the user which of `enterprises` to draft for, then call again with enterprise_id), no_access (a workspace exists but you cannot see it; do not imply it is missing), or ambiguous (the repo matches workspaces in several enterprises; pick from `candidates` and call again with workspace_id). Every non-linked status includes a `message` saying what to do next. With no git remote at all (an empty repo) the enterprise context is still returned, with repo_detection saying why. The rulesets and latest compliance state are scoped to a branch: explicit `branch`, else the checked-out branch of a checkout of this repo (reported as resolved_branch; branch_detection says why none was used and the default branch answered). On a feature branch they come from its latest completed check. Read `coverage.rulesets_source`: `workspace_settings` means no check is visible on the branch yet, and when `coverage.discovery` is automatic a full check will evaluate more rulesets than are listed, so never present the list as the complete set of rules that apply.",
  get_build_rules:
    "Read the rules of optional rulesets you selected for an unlinked repo, without reloading the whole context. Use it when get_workspace_context came back unlinked with selection_required: pick the relevant entries from its available_rulesets (rule_titles summarize each), then call this with setup.enterprise_id and the chosen ruleset_ids (an empty list if none fit). Only the selected rulesets come back; the required ones are already in the context's `rulesets`. The response's `setup` carries the required plus selected ids to pass to setup_workspace once the repo is linked. Read-only; changes no workspace settings.",
  get_ruleset_details:
    "Load the full text of every rule in a single ruleset. Returns rule id, title, full content, required flag, enabled flag, and order. Includes disabled rules (enabled: false) so you can see the whole catalog, not just what's currently active — filter on `enabled` if you only want the rules actually being evaluated. Rule bodies are long: pass detail: 'summary' to get ids, titles, and flags without them.",
  list_workspace_rulesets:
    "List every ruleset relevant to a workspace — including enterprise rulesets that exist in the catalog but this workspace hasn't opted into. Each row has `effective_enabled` (is it actually active here) and `workspace_setting` (the workspace's stored opinion, null if it's never opted in/out). Use this when you notice code introducing a resource type or concern that isn't covered by any currently-active ruleset, to check whether a relevant one already exists but just isn't attached — then offer to attach it via update_workspace_resources rather than assuming none exists. Only enterprise rulesets that are enabled and not required can be attached this way; required ones are already active regardless. On a branch, `evaluated_on_branch` (from that branch's latest completed check) is what actually applied there; `effective_enabled` is only the workspace's settings. Under automatic discovery those differ, so answer 'which rulesets apply on this branch' from evaluated_on_branch and the response's `branch` block.",
  get_compliance_evaluation:
    "Return the summary of a compliance evaluation for this workspace. With no ref, returns the latest evaluation, scoped to branch if given. Call it once to check the current state; a still-running evaluation comes back with a `next` field, and you should never call this in a loop to wait for it. The response includes a `url` to the results page — share it with the user rather than only reporting the score inline. With no ref or branch, the checked-out branch of a checkout of this workspace's repo is used and reported as resolved_branch; private Work checks from conversations you have access to count, as on every branch-scoped read. A `found: false` names the branch and means no check is visible there, not that the workspace has no evaluations.",
  wait_for_compliance_evaluation:
    "Wait for a compliance evaluation to finish and return its result, in one call. Use it right after trigger_compliance_evaluation (pass the run's id as ref) when the user wants the outcome without having to ask again. The waiting happens inside this tool: it checks the server about every 20 seconds and sends progress notifications, so never poll, sleep, or loop around it yourself. In Claude Code a call that runs past two minutes moves to a background task and the result arrives as a task notification while the user keeps working; other clients may block on it, so only call this when the user wants to wait, and prefer sharing `url` when they do not. Returns the completed evaluation (score, result, counts, url) with a `next` field, or, if the run is still going when max_wait_minutes (25 at most) is reached, the running evaluation with `url` and a `next` saying to share it and stop. The run keeps going on the server either way.",
  trigger_compliance_evaluation:
    "Start a compliance evaluation of the code already pushed to the linked branch. The platform never sees your local tree: commit and push first, or the run scores stale code while the result looks valid. Pass ref as the branch name you pushed (e.g. 'main'); never omit it (that evaluates a possibly stale checkout) and never pass a bare SHA (it records no branch). Often no manual full run is needed: with CI compliance enabled, a push to the default branch or to a branch with an open pull request auto-runs a full evaluation. After pushing, call get_compliance_evaluation once; if a run for your commit already exists, trigger only a scoped re-check (rule_ids, rule_id, or ruleset_id) for the rules you fixed. Trigger a full run yourself only when no auto-run applies, at most once per task. If the server folds your scoped request into an already-running full run, the response has deduped: true with requested_scope and effective_scope; that is not an error. The call returns immediately with the queued run, a results `url`, and a `next` field telling you what to do: share the url with the user and stop. Never poll, sleep, or estimate how long it will take.",
  list_compliance_findings:
    "Return the per-rule findings from a compliance evaluation. With no ref, uses the workspace's latest completed evaluation. Each finding's `exception` gives the workspace's current exception on the rule, if any. Only `active` is in force: `stale` no longer applies, and `pending` is a request awaiting review. Returns at most `limit` findings (default 100) and reports `findings_total` and `truncated` when more exist; narrow with status or ruleset_id. detail: 'summary' drops the long text fields for a quick survey.",
  list_compliance_exceptions:
    "List a workspace's compliance exceptions: active ones, stale ones (granted against rule text that has since changed, so no longer in force), and open requests waiting on an approver. Use it to see what's already covered before submitting, or, for an approver, to review what's waiting.",
  submit_compliance_exceptions:
    "Submit exceptions for failing rules the code can't or shouldn't fix. Only use this after remediation is exhausted and the user has agreed to the list you showed them. By default every user, approvers included, creates requests that a compliance approver reviews; nothing changes until one is approved. Set grant: true only when the user has explicitly said to grant rather than request. A grant takes effect immediately for the whole workspace with no review, and before sending it you must tell the user which rules will stop being enforced and for how long and get an explicit yes. Required rules can't carry an exception. Needs the user's own sign-in or personal access token; enterprise access tokens are refused.",
  approve_compliance_exception:
    "Approve an open exception request (compliance approvers only). Approval is final: the rule stops counting against the score on the whole workspace immediately, until revoked or expired. Call list_compliance_exceptions first, then tell the user which rule, the exception type, the justification, the expiry, and who requested it, say that it takes effect immediately, and get an explicit yes. Never approve on your own initiative.",
  reject_compliance_exception:
    "Reject an open exception request (compliance approvers only), with a reason the requester will see. Confirm with the user before calling.",
  revoke_compliance_exception:
    "End an exception that's in force (compliance approvers only). The rule counts against the score again immediately, which can fail the compliance check on open pull requests that still violate it. Confirm with the user before calling.",
  get_compliance_eval_spec:
    "Return the system prompt and conventions our CI compliance evaluator uses.",
  list_enterprise_resources:
    "Return the rulesets, MCP servers, and workflows available in an enterprise. Each resource has a required flag.",
  list_modules:
    "Discover approved company modules before writing or extending infrastructure. Each module includes source_url (underlying VCS repository), registry_source, source_kind, and versions. Versions are the Git tags in the module's own repository, with their recorded commits; latest_version is the highest stable semantic version. Write the source that source_kind names: for a registry source use registry_source and drop a leading v from the tag for version; for a Git source use source_url with the exact tag as the ref. Do not substitute the VCS URL for a linked registry module, and do not invent a version. Before using inputs and outputs, read the exact chosen version from the repository at that tag or its registry entry, never main. Check versions_status before choosing a version: only ok is a complete list; syncing, stale and error are not empty catalogs. Catalog queries read stored data and never refresh upstream, so do not repeatedly poll; last_synced_at reports freshness. Versions include historical tags even if they disappear upstream; version_revisions records tag-to-commit bindings, so use the recorded commit when inspecting a historical version.",
  list_vcs_connections:
    "Return the version-control connections (GitHub, GitLab, …) configured for an enterprise, each with its provider, host, account, the repository visibilities the enterprise allows there, and `repository_creation`: whether you can create a repository through it (available), or the one reason you cannot (connect_personal_account, personal_account_mismatch, insufficient_scope, not_permitted, unsupported_provider, user_context_required). Repositories are only ever created as the user with their own connected account, never with the enterprise connection, so a provider without that flow is unsupported_provider: the user creates the repo there and links it. Use a connection's id with list_vcs_repos and when linking a repo.",
  list_vcs_repos:
    "Return repositories accessible via a version-control connection — same shape for every provider. Each repo's `path` is the full provider path (GitLab subgroups included); pass it verbatim as repo_path when linking.",
  plan_workspace_setup:
    "Read-only. Works out everything needed to bring a repo under governance in one call: resolves the repo (auto-detected when repo_url is omitted), finds the enterprise and version-control connection that can see it, checks for a workspace that already owns it, lists unlinked workspaces the repo could join, and lists the enterprise's rulesets with the required ones pre-selected. Makes no changes. `status` is ready (a `proposed` plan plus `decisions_needed`), needs_decision (several enterprises or connections can see the repo: ask the user, then call again with enterprise_id and connection_id), already_linked, or one of two 'the repo does not exist yet' answers: no_remote (this directory has no git remote) and repo_not_found (no connection can see the repo). Both carry `targets`: every connected account the repository could be created under (for repo_not_found, only accounts matching the remote's owner, so no duplicate is created elsewhere), each with `repository_creation` and a `create` instruction. A target marked available is one infracodebase can create itself, as the user, through setup_workspace with create_repo; any other target tells you what the user must do first (connect their own account on the provider, get the integrations permission, use a read-and-write personal token, or create the repo in the provider with their own credentials and push); the target's `create.instructions` says which. Repositories are never created with the enterprise connection. One target settles the choice; several become a `target` decision: ask, then call again with enterprise_id, connection_id, and repo_name. A detection failure (git missing or refusing the directory) is an error asking for repo_url, never a plan to create. Show the user the plan and get their answer to each decision before calling setup_workspace.",
  setup_workspace:
    "Apply a plan from plan_workspace_setup after the user has confirmed it. Either creates a workspace (workspace_name + ruleset_ids) linked to the repo, or links the repo to an existing unlinked workspace (existing_workspace_id) and attaches ruleset_ids to it, then reloads the workspace context so you can write against the rules immediately. With create_repo (plus repo_name, and optionally visibility and repo_description; omit repo_path and branch, the created repository decides them) it first creates the repository on the plan's connection as the user, with their own connected account, then links its default branch; the result's `repository` carries the clone_url, and `next` says how to point the local checkout at it. Only for a target whose repository_creation is available: the server refuses any other status (unsupported provider, missing permission, read-only token, enterprise token, unconnected account) and names the fix. If the repository is created but a later step fails, the result is repository_created_but_setup_failed with `repository`: link it as `next` says; never pass create_repo again for it. Check the result: repository_linked false means the workspace exists but the link failed (see repository_error); a `warning` means the link succeeded but the delivery webhook did not register, so pushes will NOT trigger compliance until the repo is re-linked. Relay both to the user; never report an unqualified success over them. Do not call this until the user has confirmed the plan.",
  create_workspace:
    "Create a workspace with optional rulesets, MCP servers, and workflows. For a repo that came back unlinked, prefer plan_workspace_setup + setup_workspace, which do the lookups below for you. Call list_enterprise_resources first. To also link a repo, pass connection_id + repo_path + branch (from list_vcs_connections / list_vcs_repos). A repo links to at most one workspace, so first confirm with list_workspaces that no workspace already owns this repo — if one does, attach rulesets to it with update_workspace_resources instead of creating a second workspace, since the link here would fail. This tool links an existing repo; it does not create one on the provider. For a repo that does not exist yet, use plan_workspace_setup: it says which connected accounts could hold it and whether setup_workspace can create it there as the user with their own connected account (GitHub today) or whether the user must create it with their own provider credentials first. IMPORTANT: check `repository_linked` in the result whenever you request a link — false means the workspace exists but the link failed (see repository_error). A `warning` means the repo linked but its delivery webhook couldn't be registered, so pushes will NOT trigger compliance until it's re-linked — surface both to the user, never report an unqualified success over them.",
  link_workspace_to_repo:
    "Link a workspace to a repo (any provider) for compliance evaluations on push. IMPORTANT: a `warning` in the result means the repo linked but its delivery webhook couldn't be registered, so pushes will NOT trigger compliance until it's re-linked — surface it to the user, never report an unqualified success over it.",
  list_workflows:
    "List the published workflows a workspace can start: procedures an agent in infracodebase Work carries out step by step, where a rule or policy checks each result and people approve where a person must sign off. When present, launch_details gives the published version’s Terraform operation, target, and state. Each workflow comes with its inputs (key, type, whether required, choices) and its steps in order: what each step does, how it's checked, which connections it uses, and for a decision, each path and when it's taken. `can_run` says whether the caller may start them. Use it before start_workflow to find the right workflow and its required inputs.",
  start_workflow:
    "Start a published workflow in a workspace with structured inputs. The run is carried out by infracodebase, not by you: it continues after this call returns, and the same run is visible in the app and through the API. Fill the inputs from what the user asked for and ask them for any required input you don't have. Returns the run with `run_url` to share, `request_id` (reuse it if you retry, so the run isn't started twice), any `warnings` found at start, and a `next` field saying what to do. Needs permission to start workflows in the workspace.",
  rerun_workflow:
    "Start a finished workflow run again as its next attempt, after what it found was fixed: the same workflow and inputs, on the repository as it is now, with the version the workspace runs now (its pinned version, or else the latest published one). Every step runs again and records its own evidence. Only the latest attempt of a run can be re-run, once it has finished. Returns the new run with `attempt` and `retry_of`, `run_url` to share, `request_id` (reuse it if you retry), and a `next` field saying what to do. Needs permission to start workflows in the workspace.",
  get_workflow_run:
    "Read a workflow run: its status, the current step, what it's waiting for (an approval, an answer, an outside system, or a person to fix a problem), each step's status, and, once it finishes, its verified result. Call it once when the user asks or later on; never in a loop. The response's `next` says what to tell the user.",
  update_workspace_resources:
    "Add or remove rulesets, MCP servers, or workflows on a workspace. Required resources cannot be removed. Attaching a ruleset requires the caller's workspace.rulesets.manage permission — a caller without it gets a clean permission error, so it's safe to attempt. When you're the one suggesting a ruleset be attached (e.g. via list_workspace_rulesets), offer it to the user and let them confirm before calling this — don't attach it unprompted.",
};

/**
 * MCP tool annotations. Clients use them to badge read-only tools, to skip
 * permission prompts for them, and to warn before destructive ones; they cost
 * nothing where unsupported. `openWorldHint` is false throughout: every tool
 * talks to one known API, not the open internet.
 */
const readOnly = (title: string): ToolAnnotations => ({
  title,
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

const writes = (
  title: string,
  opts: { destructive: boolean; idempotent: boolean }
): ToolAnnotations => ({
  title,
  readOnlyHint: false,
  destructiveHint: opts.destructive,
  idempotentHint: opts.idempotent,
  openWorldHint: false,
});

export const TOOL_ANNOTATIONS: Record<ToolName, ToolAnnotations> = {
  list_enterprises: readOnly("List enterprises"),
  list_workspaces: readOnly("List workspaces"),
  get_workspace_context: readOnly("Get workspace context"),
  get_build_rules: readOnly("Get build rules"),
  get_ruleset_details: readOnly("Get ruleset details"),
  list_workspace_rulesets: readOnly("List workspace rulesets"),
  get_compliance_evaluation: readOnly("Get compliance evaluation"),
  wait_for_compliance_evaluation: readOnly("Wait for compliance evaluation"),
  list_compliance_findings: readOnly("List compliance findings"),
  get_compliance_eval_spec: readOnly("Get compliance evaluator spec"),
  list_compliance_exceptions: readOnly("List compliance exceptions"),
  list_enterprise_resources: readOnly("List enterprise resources"),
  list_modules: readOnly("List approved modules"),
  list_workspace_modules: readOnly("List workspace module references"),
  list_module_consumers: readOnly("List module consumers"),
  list_vcs_connections: readOnly("List version-control connections"),
  list_vcs_repos: readOnly("List repositories"),
  plan_workspace_setup: readOnly("Plan workspace setup"),
  // Creates records but never removes or replaces any.
  trigger_compliance_evaluation: writes("Trigger compliance evaluation", {
    destructive: false,
    idempotent: false,
  }),
  // Requests change nothing live; a grant waives a rule.
  submit_compliance_exceptions: writes("Submit compliance exceptions", {
    destructive: true,
    idempotent: false,
  }),
  // Waives a rule for the workspace.
  approve_compliance_exception: writes("Approve compliance exception", {
    destructive: true,
    idempotent: false,
  }),
  reject_compliance_exception: writes("Reject compliance exception", {
    destructive: false,
    idempotent: false,
  }),
  revoke_compliance_exception: writes("Revoke compliance exception", {
    destructive: true,
    idempotent: false,
  }),
  create_workspace: writes("Create workspace", { destructive: false, idempotent: false }),
  setup_workspace: writes("Set up workspace", { destructive: false, idempotent: false }),
  // Replaces an existing repo link.
  link_workspace_to_repo: writes("Link workspace to repository", {
    destructive: true,
    idempotent: true,
  }),
  // Can detach resources.
  update_workspace_resources: writes("Update workspace resources", {
    destructive: true,
    idempotent: true,
  }),
  list_workflows: readOnly("List workflows"),
  get_workflow_run: readOnly("Get workflow run"),
  // Starts work that acts on the workspace's connections; a retry with the same request ID is a no-op.
  start_workflow: writes("Start workflow", { destructive: false, idempotent: true }),
  // Starts the next attempt; a retry with the same request ID is a no-op.
  rerun_workflow: writes("Re-run workflow", { destructive: false, idempotent: true }),
};

/** Descriptions in the grouped catalog (spec 4.1), where the tools they used to
 * name are replaced. The catalog of an older server keeps the ones above. */
export const GROUPED_DESCRIPTIONS: Record<string, string> = {
  get_workspace_context:
    "Use before writing or changing infrastructure code, on every turn that touches it. Returns whether infracodebase governs this repository and, if it does, the rulesets, coding guidelines, latest compliance state and approved modules that apply on this branch. With no arguments it detects the repository open in your client; pass workspace (a name) or workspace_id to read another. include eval_spec adds how evaluations judge the code. For a workspace's settings rather than what to write against, use get_workspace. status linked: write against the rulesets and guidelines. unlinked: drafting context only; offer plan_workspace_setup. needs_enterprise, no_access or ambiguous: follow message. Reads only.",
  plan_workspace_setup:
    "Use to bring a repository under governance, after get_workspace_context says it is unlinked. Works out everything setup needs in one read: the repository (detected when repo_url is left out), the enterprise and connection that can see it, a workspace that already owns it, unlinked workspaces it could join, and the rulesets with the required ones selected. status ready returns a plan with plan_id and decisions_needed; needs_decision asks which enterprise or connection; already_linked names the workspace; no_remote and repo_not_found list where the repository could be created. Show the person the plan and get their answers, then call setup_workspace with plan_id. Changes nothing.",
  setup_workspace:
    "Use to apply a plan from plan_workspace_setup once the person has answered its decisions. Pass plan_id and changes holding only their answers: the workspace name, rulesets, an existing workspace to join, or the new repository's name and visibility. It creates the repository when the plan says to, as the person through their own connected account, then creates or links the workspace, attaches the rulesets and returns the context to write against. It refuses a plan that is out of date. If a step fails, finished lists what exists, and a retry with the same plan_id continues from there. Always relay a warning or repository_error. With no repository yet, pass enterprise_id and workspace_name without a plan to create the workspace alone, and link it later. Needs permission to create workspaces.",
};
