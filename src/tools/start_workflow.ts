import { randomUUID } from "node:crypto";
import type { ToolDef } from "./helpers.js";
import { keepRequestId, runNext, runView } from "./workflow-run.js";

/**
 * Start a published workflow. The request ID makes a retry safe: the same ID
 * and inputs return the original run instead of starting a second one, so
 * the tool returns the ID it used for the agent to reuse.
 */
export const startWorkflow: ToolDef = {
  name: "start_workflow",
  async run(ctx, a) {
    const enterpriseId = await ctx.getEnterpriseForWorkspace(a.workspace_id, a.enterprise_id);
    const requestId: string = a.request_id ?? randomUUID();
    const result = await keepRequestId(requestId, () => ctx.client.startWorkflowRun(enterpriseId, a.workspace_id, {
      client_id: requestId,
      run: {
        slug: a.slug,
        inputs: a.inputs ?? {},
        ...(a.external_reference ? { external_reference: a.external_reference } : {}),
      },
    }));
    const run = runView(result.workflow_run);
    return {
      request_id: requestId,
      run,
      warnings: result.warnings,
      next:
        (result.warnings.length
          ? "Tell the user about each warning: the run will meet these problems. "
          : "") + runNext(result.workflow_run),
    };
  },
};
