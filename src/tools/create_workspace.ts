import type { ToolDef } from "./helpers.js";

/**
 * Create a workspace linked to an existing repo (any provider). A workspace
 * without a repository keeps its history in a storage bundle the product is
 * moving away from, so this tool never creates one.
 */
export const createWorkspace: ToolDef = {
  name: "create_workspace",
  async run({ client }, a) {
    const body: Record<string, unknown> = {
      name: a.name,
      description: a.description,
      ruleset_ids: a.ruleset_ids,
      mcp_server_ids: a.mcp_server_ids,
      workflow_ids: a.workflow_ids,
    };

    const missing = ["connection_id", "repo_path", "branch"].filter((field) => !a[field]);
    if (missing.length) {
      throw new Error(
        `create_workspace links a repository, so it needs connection_id, repo_path, and branch (missing: ${missing.join(", ")}). ` +
          "For a repository that does not exist yet, use plan_workspace_setup, then setup_workspace with create_repo."
      );
    }
    body.repository = { connection_id: a.connection_id, path: a.repo_path, branch: a.branch };

    return a.request_id ? client.createWorkspace(a.enterprise_id, body, a.request_id) : client.createWorkspace(a.enterprise_id, body);
  },
};
