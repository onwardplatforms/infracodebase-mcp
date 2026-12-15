import { z } from "zod";
import type { InfracodebaseClient } from "./client.js";

const rows = z.object({
  data: z.array(
    z.object({ id: z.string().min(1), slug: z.string(), scope: z.string().optional() }),
  ),
  next_cursor: z.string().nullable().optional(),
});
const linked = z.object({
  status: z.literal("linked"),
  workspace: z.object({ id: z.string(), enterprise: z.object({ id: z.string() }) }),
});

export interface CuratedManifestTool {
  description?: string;
  examples?: Record<string, unknown>[];
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  binding: { path: string };
}
export function referenceAliases(properties: unknown) {
  const aliases = new Map<string, string>();
  if (properties && typeof properties === "object") {
    for (const [field, schema] of Object.entries(properties)) {
      if (
        schema &&
        typeof schema === "object" &&
        ["enterprise_id", "workspace_id", "workflow_id", "ruleset_id"].includes(
          schema["x-resolves-to"],
        )
      )
        aliases.set(schema["x-resolves-to"], field);
    }
  }
  return aliases;
}

export async function resolveReferences(
  input: Record<string, unknown>,
  properties: unknown,
  path: string,
  client: InfracodebaseClient,
) {
  const args = { ...input };
  const aliases = referenceAliases(properties);
  if (!aliases.size) return args;

  async function lookup(
    resource: string,
    collection: string,
    filters: Record<string, string> = {},
  ) {
    const key = resource + "_id";
    const alias = aliases.get(key);
    if (!alias || args[alias] === undefined) return;
    if (args[key] !== undefined) throw new Error("Choose either " + key + " or " + alias + ".");
    const slug = z.string().min(1).max(200).parse(args[alias]);
    const query = new URLSearchParams({ slug, limit: "2", ...filters });
    const result = await client.callManifestResource("GET", collection + "?" + query, {});
    let page = rows.parse(result.data);
    if (!page.data.length && resource === "workspace") {
      query.set("archived", "true");
      page = rows.parse(
        (await client.callManifestResource("GET", collection + "?" + query, {})).data,
      );
    }
    const matches = page.data.filter((row) => row.slug === slug);
    if (matches.length !== 1 || page.next_cursor)
      throw new Error("Choose one visible " + resource + " from its list and pass its ID.");
    args[key] = matches[0].id;
    delete args[alias];
  }

  await lookup("enterprise", "/enterprises");
  if (
    aliases.has("enterprise_id") &&
    !args.enterprise_id &&
    typeof args.workspace_id === "string"
  ) {
    const result = await client.callManifestResource(
      "GET",
      "/workspace-context?" + new URLSearchParams({ workspace_id: args.workspace_id }),
      {},
    );
    const context = linked.safeParse(result.data);
    if (!context.success || context.data.workspace.id !== args.workspace_id)
      throw new Error("Choose a visible workspace or supply its enterprise ID.");
    args.enterprise_id = context.data.workspace.enterprise.id;
  }
  if (aliases.has("workspace_id") && args.workspace_slug !== undefined && !args.enterprise_id)
    throw new Error("Supply enterprise_id or enterprise_slug to identify this workspace slug.");
  const enterprise = "/enterprises/" + encodeURIComponent(String(args.enterprise_id));
  await lookup("workspace", enterprise + "/workspaces", { kinds: "STANDARD,TEMPLATE,MODULE" });
  const workspace = enterprise + "/workspaces/" + encodeURIComponent(String(args.workspace_id));
  if (aliases.has("ruleset_id") && args.ruleset_slug !== undefined) {
    const owner = path.startsWith("/me/")
      ? "/me"
      : path.includes("/workspaces/{")
        ? workspace
        : enterprise;
    if (owner !== "/me" && !args.enterprise_id)
      throw new Error("Choose an enterprise before resolving its ruleset slug.");
    if (owner === workspace && !args.workspace_id)
      throw new Error("Choose a workspace before resolving its ruleset slug.");
    await lookup("ruleset", owner + "/rulesets");
  }
  if (aliases.has("workflow_id") && args.workflow_slug !== undefined && !args.enterprise_id)
    throw new Error("Choose an enterprise before resolving its workflow slug.");
  await lookup("workflow", enterprise + "/workflows");
  return args;
}
