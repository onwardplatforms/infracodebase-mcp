import type { ToolDef } from "./helpers.js";
import { runNext, runView } from "./workflow-run.js";

/** A workflow run's current step, what it waits on, and its verified result. */
export const getWorkflowRun: ToolDef = {
  name: "get_workflow_run",
  async run(ctx, a) {
    const enterpriseId = await ctx.getEnterpriseForWorkspace(a.workspace_id, a.enterprise_id);
    const run =
      a.wait === undefined
        ? await ctx.client.getWorkflowRun(enterpriseId, a.workspace_id, a.run_id)
        : await ctx.client.getWorkflowRun(enterpriseId, a.workspace_id, a.run_id, a.wait);
    return {
      ...runView(run),
      ...(typeof run.lifecycle === "string" && {
        lifecycle: run.lifecycle,
        status_reason: run.status_reason,
      }),
      next: runNext(run),
    };
  },
};
