/**
 * Tool registry — the single, self-documenting list of every MCP tool the
 * server exposes.
 *
 * Each tool lives in its own file (one `ToolDef` per file) and is imported
 * here. The `TOOLS` array below is the source of truth for what's registered:
 * to add a tool, create `src/tools/<name>.ts` and add its export to the list.
 * Shared plumbing (the API client, workspace→enterprise resolution, repo
 * detection, and the registerTool wrapper) lives in `helpers.ts`; input
 * schemas, descriptions, and annotations live in `validation.ts`.
 */

import type { CuratedManifestTool } from "../resource-references.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ServerContext } from "../server.js";
import { createToolContext, registerTool, type ToolDef } from "./helpers.js";

import { listEnterprises } from "./list_enterprises.js";
import { listWorkspaces } from "./list_workspaces.js";
import { getWorkspaceContext } from "./get_workspace_context.js";
import { getBuildRules } from "./get_build_rules.js";
import { getRulesetDetails } from "./get_ruleset_details.js";
import { listWorkspaceRulesets } from "./list_workspace_rulesets.js";
import { getComplianceEvaluation } from "./get_compliance_evaluation.js";
import { waitForComplianceEvaluation } from "./wait_for_compliance_evaluation.js";
import { triggerComplianceEvaluation } from "./trigger_compliance_evaluation.js";
import { listComplianceFindings } from "./list_compliance_findings.js";
import { getComplianceEvalSpec } from "./get_compliance_eval_spec.js";
import { listComplianceExceptions } from "./list_compliance_exceptions.js";
import { submitComplianceExceptions } from "./submit_compliance_exceptions.js";
import { approveComplianceException } from "./approve_compliance_exception.js";
import { rejectComplianceException } from "./reject_compliance_exception.js";
import { revokeComplianceException } from "./revoke_compliance_exception.js";
import { listEnterpriseResources } from "./list_enterprise_resources.js";
import { listModules } from "./list_modules.js";
import { listWorkspaceModules } from "./list_workspace_modules.js";
import { listModuleConsumers } from "./list_module_consumers.js";
import { listVcsConnections } from "./list_vcs_connections.js";
import { listVcsRepos } from "./list_vcs_repos.js";
import { planWorkspaceSetup } from "./plan_workspace_setup.js";
import { setupWorkspace } from "./setup_workspace.js";
import { createWorkspace } from "./create_workspace.js";
import { linkWorkspaceToRepo } from "./link_workspace_to_repo.js";
import { updateWorkspaceResources } from "./update_workspace_resources.js";
import { listWorkflows } from "./list_workflows.js";
import { startWorkflow } from "./start_workflow.js";
import { getWorkflowRun } from "./get_workflow_run.js";
import { rerunWorkflow } from "./rerun_workflow.js";

/** Every tool registered on the server, in registration order. */
export const TOOLS: ToolDef[] = [
  // Workspace
  listEnterprises,
  listWorkspaces,
  getWorkspaceContext,
  getBuildRules,
  // Rulesets
  getRulesetDetails,
  listWorkspaceRulesets,
  // Compliance
  getComplianceEvaluation,
  waitForComplianceEvaluation,
  triggerComplianceEvaluation,
  listComplianceFindings,
  getComplianceEvalSpec,
  // Compliance exceptions
  listComplianceExceptions,
  submitComplianceExceptions,
  approveComplianceException,
  rejectComplianceException,
  revokeComplianceException,
  // Enterprise resources
  listEnterpriseResources,
  listModules,
  listWorkspaceModules,
  listModuleConsumers,
  // Version control
  listVcsConnections,
  listVcsRepos,
  // Setup
  planWorkspaceSetup,
  setupWorkspace,
  createWorkspace,
  linkWorkspaceToRepo,
  updateWorkspaceResources,
  // Workflows
  listWorkflows,
  startWorkflow,
  getWorkflowRun,
  rerunWorkflow,
];

const optionalToolsets: Record<string, string> = {
  approve_compliance_exception: "compliance_admin",
  reject_compliance_exception: "compliance_admin",
  revoke_compliance_exception: "compliance_admin",
  get_compliance_eval_spec: "compliance_admin",
  update_workspace_resources: "workspace_admin",
  list_enterprise_resources: "workspace_admin",
  list_workspace_modules: "workspace_admin",
  list_module_consumers: "workspace_admin",
  list_vcs_connections: "integrations",
  list_vcs_repos: "integrations",
  rerun_workflow: "workflows",
};
export function curatedToolLoader(
  server: McpServer,
  context: ServerContext,
  registered: Set<string>,
) {
  const ctx = createToolContext(context);
  const known = new Set(["core", ...Object.values(optionalToolsets)]);
  function load(enabled: Set<string>, live?:{known:Set<string>;available:Set<string>; requiredKeys:Set<string>; schemas:Map<string,CuratedManifestTool>}, only?: Set<string>, descriptions?: Record<string, string>) {
    for (const tool of TOOLS) {
      if (only && !only.has(tool.name)) continue;
      if(live?.known.has(tool.name) && !live.available.has(tool.name)) continue;
      const toolset = only ? "core" : (optionalToolsets[tool.name] ?? "core");
      if (registered.has(tool.name) || (!enabled.has("all") && !enabled.has(toolset))) continue;
      registerTool(server, tool, ctx, live?.requiredKeys.has(tool.name), live?.schemas.get(tool.name), !!live, descriptions?.[tool.name]);
      registered.add(tool.name);
    }
  }
  return { known, load };
}

/** Register every tool in {@link TOOLS} on the server. */
export async function registerAllTools(server: McpServer, context: ServerContext): Promise<void> {
  const ctx = createToolContext(context);
  for (const tool of TOOLS) registerTool(server, tool, ctx);
}
