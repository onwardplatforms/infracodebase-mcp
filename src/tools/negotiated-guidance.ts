// Composed tools can take different inputs from the underlying HTTP operation.
// Their descriptions follow the package's public arguments and workflow.
const descriptions: Record<string, string> = {
  get_workspace_context:
    "Start here before changing infrastructure. Read the current workspace, applicable rules, build guidelines and compliance status with your workspace access. Omit the repository to detect it from your local checkout, or choose a workspace explicitly. An unlinked repository can return a choice of rulesets or enterprises. Follow the returned next instruction or use plan_workspace_setup to review its setup options.",
  get_build_rules:
    "Read the rules for the optional rulesets selected for an unlinked repository. First call get_workspace_context, choose the relevant rulesets from the setup choices it returned, and pass their IDs. An empty selection accepts only required rules. Use the resulting guidance before editing code. The current credential must be able to read the selected enterprise rulesets.",
  plan_workspace_setup:
    "Inspect how to govern a repository before creating or linking a workspace. Use your workspace access to resolve the current checkout or supply its repository URL. The result identifies an existing owner, a choice of targets, a missing personal provider connection or a proposed change. Show the plan and resolve each decision with the user before calling setup_workspace.",
  setup_workspace:
    "Apply the user's confirmed plan from plan_workspace_setup. Requires access to create or update the target workspace and, for repository creation, a personal provider grant. Check repository_linked and warnings before reporting success. If the repository was created but a later step failed, reuse that repository. Call get_workspace_context to verify the resulting link and rules.",
  create_workspace:
    "Create a workspace linked to an existing repository, with the chosen rulesets. Requires workspace creation permission in the enterprise. For an unlinked checkout, use plan_workspace_setup to identify its owner and compatible connections first. Inspect repository_linked and warnings before reporting success. Call get_workspace_context to verify the workspace's repository and effective rules.",
  start_workflow:
    "Start a published workflow and return its run URL. First call list_workflows to read the selected workflow's slug and required inputs. Ask for any missing values. Use the workspace credential authorized to start it, and keep the original request ID when retrying the same inputs. Call get_workflow_run with the returned run to read its progress or identify the next human decision.",
  rerun_workflow:
    "Start another attempt of a finished workflow after the earlier problem has been addressed. The workspace must allow a new run. Review the most recent attempt and its evidence first. The new attempt runs every step against the current repository and the version selected by the workspace. Reuse its request ID for retries. Call get_workflow_run to follow the new attempt.",
  get_workflow_run:
    "Read the status, current step and verified result of a workflow run you can view in the workspace. Use the run returned by start_workflow or selected by the user. The response identifies what the run is waiting for and what evidence is ready. Follow its next instruction and share its run URL with the user. Avoid polling repeatedly while a person or external system needs to act.",
  get_compliance_evaluation:
    "Read the latest or a selected compliance evaluation with workspace compliance view permission. Choose the linked branch or the evaluation ID returned by trigger_compliance_evaluation. Share the result URL and report the evaluated revision. If processing is still underway, call wait_for_compliance_evaluation for the same evaluation. Use list_compliance_findings to inspect the outcome.",
  wait_for_compliance_evaluation:
    "Wait for a specific evaluation with workspace compliance view permission. Pass the evaluation ID from trigger_compliance_evaluation and let the tool wait for a status change. Use its result URL and report any failure or timeout. Once the evaluation finishes, use list_compliance_findings for rule-level evidence. A timeout does not cancel the underlying evaluation.",
  trigger_compliance_evaluation:
    "Start a compliance evaluation with workspace compliance manage permission. Choose the linked branch that contains the pushed code. Local uncommitted changes are outside the evaluation. Reuse the same request ID for a retry of the original request. Call wait_for_compliance_evaluation with the returned evaluation ID. Report the checked revision and link when it finishes.",
  list_workspace_rulesets:
    "List rulesets relevant to a workspace with workspace ruleset view permission. Compare each effective setting with the preference stored for this workspace. The enterprise catalog may include rulesets that are available but inactive here. Call get_ruleset_details to inspect a selected ruleset before proposing that the user attach or remove it.",
  submit_compliance_exceptions:
    "Request exceptions for specific compliance rules in a workspace you can manage. Read list_compliance_findings first and explain the reason, branch and expiration for each proposed exception. A request can require an independent reviewer. Reuse the request ID when retrying the same change. Use list_compliance_exceptions to verify which requests are pending or active.",
  list_modules:
    "Find approved reusable infrastructure modules visible in the selected enterprise with module view permission. Use exact returned module IDs and tags. Check versions_status, provider constraints and the consumer's locks before selecting a release. Follow next_cursor for the rest of the catalog. For existing consumers, use enable_toolsets with workspace_admin, then list_module_consumers.",
  list_vcs_connections:
    "List version-control connections your enterprise makes available for repository selection. Choose the enterprise first and distinguish its installed connection from the user's personal provider account. A visible connection can still require personal sign-in for writes. Call list_vcs_repos with the selected connection and use a repository identity returned by the provider.",
};
export function negotiatedDescription(name: string, contract?: string) {
  return descriptions[name] ?? contract;
}

const requestId = "01902df9-e8d1-47bb-b83b-f8da70abe021";
export const curatedExamples: Record<string, Record<string, unknown>[]> = {
  start_workflow: [
    {
      workspace_id: "platform-sandbox-id",
      slug: "account-request",
      inputs: { environment: "sandbox" },
      request_id: requestId,
    },
  ],
  submit_compliance_exceptions: [
    {
      workspace_id: "platform-sandbox-id",
      request_id: requestId,
      exceptions: [
        {
          rule_id: "team-tag-rule-id",
          type: "not_applicable",
          justification: "The owning account applies the team tag centrally.",
        },
      ],
    },
  ],
  create_workspace: [
    {
      enterprise_id: "enterprise-id",
      name: "Platform sandbox",
      ruleset_ids: ["ownership-ruleset-id"],
      connection_id: "connection-id",
      repo_path: "example/platform-sandbox",
      branch: "main",
      request_id: requestId,
    },
  ],
  plan_workspace_setup: [{ repo_url: "https://github.com/example/platform-sandbox" }],
  setup_workspace: [
    {
      enterprise_id: "enterprise-id",
      connection_id: "connection-id",
      repo_path: "example/platform-sandbox",
      branch: "main",
      workspace_name: "Platform sandbox",
      ruleset_ids: ["ownership-ruleset-id"],
      request_id: requestId,
    },
  ],
};
