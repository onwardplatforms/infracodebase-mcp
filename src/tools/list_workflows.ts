import type { ToolDef } from "./helpers.js";

export const LIST_NEXT =
  "To run one, call start_workflow with its slug and every required input, taken from what the " +
  "user asked for. Ask the user for a required input you don't have; never guess one.";

export const CANNOT_RUN_NEXT =
  "You can view these workflows. To start one, you need permission to edit this workspace and run workflows. " +
  "If you use a personal access token or OAuth, it also needs write access.";

/** Published workflows a workspace can start, with each one's inputs and steps. */
export const listWorkflows: ToolDef = {
  name: "list_workflows",
  async run(ctx, a) {
    const enterpriseId = await ctx.getEnterpriseForWorkspace(a.workspace_id, a.enterprise_id);
    const result =
      a.cursor || a.limit
        ? await ctx.client.listWorkflows(enterpriseId, a.workspace_id, {
            cursor: a.cursor,
            limit: a.limit,
          })
        : await ctx.client.listWorkflows(enterpriseId, a.workspace_id);
    return {
      can_run: result.can_run,
      workflows: result.data,
      ...(result.has_more !== undefined && {
        has_more: result.has_more,
        next_cursor: result.next_cursor,
      }),
      next: result.data.length === 0 ? undefined : result.can_run ? LIST_NEXT : CANNOT_RUN_NEXT,
    };
  },
};
