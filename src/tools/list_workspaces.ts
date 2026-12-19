import { WORKSPACE_PAGE_LIMIT } from "../client.js";
import type { ToolDef } from "./helpers.js";

export const TRUNCATED_NEXT =
  `This enterprise has more workspaces than one call returns (at most ${WORKSPACE_PAGE_LIMIT}), ` +
  "and the API has no cursor to page further. To reach a specific workspace, pass slug here, " +
  "or call get_workspace_context with its repo_url or workspace_id.";

export const listWorkspaces: ToolDef = {
  name: "list_workspaces",
  async run({ client }, a) {
    const limit = a.limit ?? WORKSPACE_PAGE_LIMIT;
    const result = await client.listWorkspaces(a.enterprise_id, a.kinds, {
      limit,
      slug: a.slug,
      cursor: a.cursor,
      ...(a.archived && {archived:true}),
    });
    if (result.next_cursor !== undefined) {
      return {
        ...result,
        truncated: result.next_cursor !== null,
        ...(result.next_cursor && { next: "Pass next_cursor as cursor with the same filters to read the next page." }),
      };
    }
    const truncated = !a.slug && (result.data ?? []).length >= limit;
    return truncated ? { ...result, truncated, next: TRUNCATED_NEXT } : { ...result, truncated };
  },
};
