import { randomUUID } from "node:crypto";
import type { ToolDef } from "./helpers.js";
import { keepRequestId, runNext, runView } from "./workflow-run.js";

/**
 * Start a finished run again as its next attempt: the same workflow, inputs
 * and reference, on the repository as it is now. Like start_workflow, the
 * request ID makes a retry safe, so the tool returns the one it used.
 */
export const rerunWorkflow: ToolDef = {
  name: "rerun_workflow",
  async run(ctx, a) {
    const enterpriseId = await ctx.getEnterpriseForWorkspace(a.workspace_id, a.enterprise_id);
    const requestId: string = a.request_id ?? randomUUID();
    const result = await keepRequestId(requestId, () => ctx.client.rerunWorkflowRun(enterpriseId, a.workspace_id, a.run_id, {
      client_id: requestId,
      ...(a.note ? { note: a.note } : {}),
    }));
    return {
      request_id: requestId,
      run: runView(result.workflow_run),
      warnings: result.warnings,
      next:
        (result.warnings.length
          ? "Tell the user about each warning: the run will meet these problems. "
          : "") + runNext(result.workflow_run),
    };
  },
};
