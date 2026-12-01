import type { ToolDef } from "./helpers.js";

export const LIST_NEXT =
  "To run one, call start_workflow with its slug and every required input, taken from what the " +
  "user asked for. Ask the user for a required input you don't have; never guess one.";

export const CANNOT_RUN_NEXT =
  "You can see these workflows but can't start them in this workspace: starting one needs the " +
  "Start published workflows permission (Editor and up). Tell the user.";

/** Published workflows a workspace can start, with each one's inputs and steps. */
export const listWorkflows: ToolDef = {
  name: "list_workflows",
  async run(ctx, a) {
    const enterpriseId = await ctx.getEnterpriseForWorkspace(a.workspace_id, a.enterprise_id);
    const result = await ctx.client.listWorkflows(enterpriseId, a.workspace_id);
    return {
      can_run: result.can_run,
      workflows: result.data,
      next: result.data.length === 0 ? undefined : result.can_run ? LIST_NEXT : CANNOT_RUN_NEXT,
    };
  },
};
