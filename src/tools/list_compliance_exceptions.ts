import type { ToolDef } from "./helpers.js";

/** Active exceptions and open requests for a workspace. */
export const listComplianceExceptions: ToolDef = {
  name: "list_compliance_exceptions",
  async run(ctx, a) {
    const enterpriseId = await ctx.getEnterpriseForWorkspace(a.workspace_id, a.enterprise_id);
    const page=a.limit || a.cursor ? {limit:a.limit,cursor:a.cursor} : undefined;
    const result=page ? await ctx.client.listComplianceExceptions(enterpriseId,a.workspace_id,page) : await ctx.client.listComplianceExceptions(enterpriseId,a.workspace_id);
    return {exceptions:result.data,...(result.has_more!==undefined && {has_more:result.has_more,next_cursor:result.next_cursor})};
  },
};
