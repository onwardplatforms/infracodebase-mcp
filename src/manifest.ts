import { resolveReferences, type CuratedManifestTool } from "./resource-references.js";
import { registerLocalDiagrams } from "./local-diagrams.js";
import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ApiError, withAgentSession, type InfracodebaseClient } from "./client.js";
import snapshot from "./fixtures/manifest.json" with { type: "json" };
import { renderResult } from "./result-content.js";
import { VERSION } from "./version.js";
import { groupedToolSchema } from "./grouped.js";
import { registerGroupedCatalog } from "./catalog.js";

const manifestHeader = z.object({
  schema_version: z.literal(1),
  min_package_version: z.string(),
  tools: z.array(z.unknown()),
  toolset_instructions: z.record(z.string(), z.string()).optional(),
  server_instructions: z.string().optional(),
  toolsets: z.record(z.string(), z.object({ label: z.string(), in_all: z.boolean() })).optional(),
  grouped_tools: z.array(groupedToolSchema).optional(),
  hand_written_tools: z
    .array(
      z.object({
        name: z.string(),
        title: z.string(),
        toolset: z.string(),
        effect: z.enum(["read", "write"]),
        openWorld: z.boolean().optional(),
        operations: z.array(z.string()),
      }),
    )
    .optional(),
  by_id: z.array(z.string()).optional(),
  legacy_aliases: z
    .array(
      z.object({
        name: z.string(),
        replaced_by: z.string(),
        arguments: z.record(z.string(), z.unknown()),
      }),
    )
    .optional(),
  content_hash: z.string().regex(/^[0-9a-f]{64}$/),
});

const fieldMap = z.record(z.string(), z.string());
const manifestTool = z.object({
  operation_id: z.string().min(1),
  permission: z.string(),
  name: z.string().regex(/^[a-z][a-z0-9_]*$/),
  description: z.string(),
  next: z.string().optional(),
  examples: z.array(z.record(z.string(), z.unknown())).max(3).optional(),
  toolset: z.string().min(1),
  view_id: z.string().optional(),
  /** The result carries a credential shown once, such as a token or signing secret. */
  returns_secret: z.literal(true).optional(),
  inputSchema: z.record(z.string(), z.unknown()),
  outputSchema: z.record(z.string(), z.unknown()).optional(),
  annotations: z.object({
    readOnlyHint: z.boolean(),
    openWorldHint: z.boolean().optional(),
    destructiveHint: z.boolean().optional(),
    idempotentHint: z.boolean().optional(),
  }),
  binding: z.object({
    method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
    path: z.string().regex(/^\/(?:[A-Za-z0-9_-]+|\{\w+\})(?:\/(?:[A-Za-z0-9_-]+|\{\w+\}))*$/),
    path_args: fieldMap,
    query_args: fieldMap,
    header_args: z
      .object({ "If-Match": z.string().optional(), "Idempotency-Key": z.string().optional() })
      .strict(),
    body_args: fieldMap,
    success: z.record(
      z.string(),
      z.object({ body: z.enum(["empty", "json"]), schema: z.string().optional() }),
    ),
  }),
});

function versionParts(value: string) {
  if (!/^\d+\.\d+\.\d+$/.test(value)) throw new Error("Unrecognized MCP package version.");
  return value.split(".").map(Number);
}

function supportsVersion(minimum: string) {
  const installed = versionParts(VERSION);
  const required = versionParts(minimum);
  const difference = installed.map((part, i) => part - required[i]).find((part) => part !== 0);
  return difference === undefined || difference > 0;
}

export type Tool = z.infer<typeof manifestTool>;
type Args = Record<string, unknown>;

function bind(tool: Tool, args: Args) {
  const { binding } = tool;
  const usable = (value: unknown): value is string =>
    typeof value === "string" && !!value && value !== "." && value !== "..";
  // Name every missing ID at once, so the caller fixes the call in one step.
  const missing = [...binding.path.matchAll(/\{(\w+)\}/g)]
    .map(([, key]) => binding.path_args[key])
    .filter((arg) => !usable(args[arg]));
  if (missing.length) {
    const ids = missing.join(" and ");
    // Say where the session's own IDs come from; any other ID comes from the
    // read that lists it.
    const session = missing.filter((arg) => arg === "workspace_id" || arg === "enterprise_id");
    const source = session.length
      ? " get_workspace_context for this repository gives " + session.join(" and ") + ", or list_enterprises and list_workspaces."
      : "";
    throw new Error("Pass " + ids + ": " + tool.name + " needs " + (missing.length > 1 ? "them" : "it") + "." + source);
  }
  const path = binding.path.replace(/\{(\w+)\}/g, (_, key: string) =>
    encodeURIComponent(args[binding.path_args[key]] as string),
  );
  const query = new URLSearchParams();
  for (const [key, arg] of Object.entries(binding.query_args)) {
    const value = args[arg];
    if (value === undefined) continue;
    for (const entry of Array.isArray(value) ? value : [value]) query.append(key, String(entry));
  }
  const headers: Record<string, string> = {};
  for (const [header, arg] of Object.entries(binding.header_args)) {
    if (arg && args[arg] !== undefined) headers[header] = String(args[arg]);
  }
  const body: Args = Object.create(null);
  for (const [pointer, arg] of Object.entries(binding.body_args)) {
    if (args[arg] === undefined) continue;
    if (!pointer.startsWith("/")) throw new Error("Invalid JSON body binding.");
    const keys = pointer
      .slice(1)
      .split("/")
      .map((k) => k.replace(/~1/g, "/").replace(/~0/g, "~"));
    let target = body;
    for (const key of keys.slice(0, -1)) {
      if (!(key in target)) target[key] = Object.create(null);
      if (
        !target[key] ||
        typeof target[key] !== "object" ||
        Object.getPrototypeOf(target[key]) !== null
      )
        throw new Error("Overlapping body bindings.");
      target = target[key] as Args;
    }
    target[keys[keys.length - 1]] = args[arg];
  }
  return {
    path: path + (query.size ? "?" + query : ""),
    headers,
    body: Object.keys(binding.body_args).length ? body : undefined,
  };
}

/** The product shows these secrets once to a person. Through MCP the value would
 * reach the host's structured output, logs and model context. */
export const SECRET_REFUSAL_MESSAGE =
  "This operation returns a secret that is shown only once, so it is not available through MCP, where the value could be logged or kept in the conversation. Do this in Infracodebase instead.";

function secretRefusal(tool: Tool) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: SECRET_REFUSAL_MESSAGE }],
    structuredContent: {
      code: "secret_not_returned",
      message: SECRET_REFUSAL_MESSAGE,
      operation_id: tool.operation_id,
    },
  };
}

export function prepare(tool: Tool, client: InfracodebaseClient) {
  const decoded = z.fromJSONSchema(tool.inputSchema);
  const input = tool.examples ? decoded.meta({ examples: tool.examples }) : decoded;
  const output = tool.outputSchema && z.fromJSONSchema(tool.outputSchema);
  if (!(input instanceof z.ZodObject)) throw new Error("Expected an object input for " + tool.name);
  const wireOutput = output
    ? z.looseObject({}).meta({
        anyOf: [
          tool.outputSchema,
          ...(tool.binding.method === "GET"
            ? [
                {
                  type: "object",
                  properties: {
                    object: { const: "resource_link" },
                    uri: { type: "string" },
                    size_bytes: { type: "number" },
                    warnings: { type: "array", items: { type: "string" } },
                  },
                  required: ["object", "uri", "size_bytes", "warnings"],
                },
              ]
            : []),
          {
            type: "object",
            properties: { code: { type: "string" }, message: { type: "string" } },
            required: ["code", "message"],
          },
        ],
      })
    : undefined;
  /** Validate, bind and call the operation, returning its raw response.
   * Grouped tools build their own result from this. Errors throw. */
  async function invoke(
    raw: Args,
    options: { mcpResult?: boolean; headers?: Record<string, string> } = {},
  ) {
    // Grouped tools call here too, so they refuse a one-time secret the same way.
    if (tool.returns_secret) throw new Error(SECRET_REFUSAL_MESSAGE);
    const keyField = tool.binding.header_args["Idempotency-Key"];
    const args = input.parse(raw) as Args;
    const resolved = await resolveReferences(
      args,
      tool.inputSchema.properties,
      tool.binding.path,
      client,
    );
    const { path, headers, body } = bind(tool, resolved);
    Object.assign(headers, options.headers);
    if (tool.binding.method === "GET" && options.mcpResult !== false)
      headers.Accept = "application/vnd.infracodebase.mcp-result+json";
    const result = await client.callManifestResource(tool.binding.method, path, headers, body);
    return { ...result, requestId: keyField ? (args[keyField] as string | undefined) : undefined, args, headers };
  }
  async function execute(raw: Args) {
    // Refused before any request, so the secret is never created where this host
    // could log it or keep it in the conversation.
    if (tool.returns_secret) return secretRefusal(tool);
    const keyField = tool.binding.header_args["Idempotency-Key"];
    const required =
      Array.isArray(tool.inputSchema.required) && tool.inputSchema.required.includes(keyField);
    const requestId = keyField
      ? (raw[keyField] ?? (required ? undefined : randomUUID()))
      : undefined;
    try {
      const { headers, args, ...result } = await invoke(keyField ? { ...raw, [keyField]: requestId } : raw);
      const success = tool.binding.success[String(result.status)];
      if (!success) throw new Error("Unexpected success status for " + tool.name);
      const meta = {
        ...(headers["Idempotency-Key"] && { request_id: headers["Idempotency-Key"] }),
        ...(result.etag && { etag: result.etag }),
      };
      if (success.body === "empty")
        return { content: [{ type: "text" as const, text: "Completed." }], _meta: meta };
      const data: Record<string, unknown> = {
        ...result.data,
        ...(result.etag && { etag: result.etag }),
      };
      if (result.readLink) {
        const linked = z
          .object({
            object: z.literal("resource_link"),
            size_bytes: z.number().nonnegative(),
            warnings: z.array(z.string()),
          })
          .parse(data);
        return {
          structuredContent: { ...linked, uri: result.readLink },
          content: [
            { type: "text" as const, text: linked.warnings.join(" ") + " " + result.readLink },
            {
              type: "resource_link" as const,
              uri: result.readLink,
              name: tool.operation_id,
              mimeType: "application/json",
              size: linked.size_bytes,
            },
          ],
          _meta: meta,
        };
      }
      output?.parse(data);
      if (
        tool.operation_id === "diagrams.render" &&
        typeof data.data === "string" &&
        (data.mime_type === "image/png" || data.mime_type === "image/svg+xml")
      ) {
        return {
          structuredContent: { ...data, diagram: args.diagram, path: args.path },
          content: [
            {
              type: "text" as const,
              text:
                typeof data.web_url === "string"
                  ? "Open the rendered diagram: " + data.web_url
                  : "Rendered the diagram.",
            },
            { type: "image" as const, mimeType: data.mime_type, data: data.data },
          ],
          _meta: meta,
        };
      }
      const rendered = renderResult(tool.operation_id, data, tool.outputSchema);
      if (tool.next && !data.next) rendered.text += "\nNext: " + tool.next + ".";
      if (Array.isArray(data.warnings)) {
        const warnings = data.warnings.filter((w): w is string => typeof w === "string");
        if (warnings.length) {
          rendered.warnings.push(...warnings);
          rendered.text += "\n" + warnings.join(" ");
        }
      }
      if (result.pageReduced) {
        const warning =
          "The API reduced the page to fit the response budget. Follow next_cursor to continue.";
        rendered.warnings.push(warning);
        rendered.text += "\n" + warning;
      }
      return {
        structuredContent: rendered.data,
        content: [{ type: "text" as const, text: rendered.text }],
        _meta: { ...meta, ...(rendered.warnings.length && { warnings: rendered.warnings }) },
      };
    } catch (error) {
      return {
        isError: true,
        content: [
          { type: "text" as const, text: error instanceof Error ? error.message : String(error) },
        ],
        ...(error instanceof ApiError &&
          error.errorResponse?.code && { structuredContent: error.errorResponse }),
        ...(typeof requestId === "string" && { _meta: { request_id: requestId } }),
      };
    }
  }
  // Zod removes examples from the input view of transforming schemas. Publish
  // the instance's actual wire schema. execute() validates and decodes each call.
  const advertisedInput = tool.examples
    ? z
        .looseObject({})
        .superRefine((args, ctx) => {
          const parsed = input.safeParse(args);
          if (!parsed.success)
            for (const issue of parsed.error.issues)
              ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });
        })
        .meta({ ...tool.inputSchema, examples: tool.examples })
    : input;
  return { tool, input: advertisedInput, wireOutput, execute, invoke };
}

function decodeManifest(payload: unknown) {
  const manifest = manifestHeader.parse(payload);
  if (!supportsVersion(manifest.min_package_version))
    throw new Error("Upgrade the MCP package to use this instance's tool manifest.");
  const tools = manifest.tools.map((entry) => manifestTool.parse(entry));
  if (
    new Set(tools.map((t) => t.name)).size !== tools.length ||
    new Set(tools.map((t) => t.operation_id)).size !== tools.length
  )
    throw new Error("The instance returned duplicate tool names or operation IDs.");
  return { ...manifest, tools };
}

export function initialToolsets() {
  return new Set([
    "core",
    ...(process.env.INFRACODEBASE_TOOLSETS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  ]);
}

export async function loadManifest(client: InfracodebaseClient) {
  let payload: unknown;
  let usingSnapshot = false;
  try {
    payload = await client.getManifest();
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      return null;
    }
    if (
      error instanceof ApiError &&
      error.status < 500 &&
      error.status !== 401 &&
      error.status !== 429
    )
      throw error;
    usingSnapshot = true;
    payload = snapshot;
    console.error(
      "[infracodebase-mcp] Showing bundled tools. Live access will be checked when you call one.",
    );
  }
  return { catalog: decodeManifest(payload), usingSnapshot };
}

export async function registerManifestTools(
  server: McpServer,
  client: InfracodebaseClient,
  registered: Set<string>,
  curated: {
    known: Set<string>;
    load: (
      enabled: Set<string>,
      live?: {
        known: Set<string>;
        available: Set<string>;
        requiredKeys: Set<string>;
        schemas: Map<string, CuratedManifestTool>;
      },
      only?: Set<string>,
    ) => void;
  },
  listRoots: () => Promise<string[]> = async () => [],
  loaded?: Awaited<ReturnType<typeof loadManifest>>,
) {
  const negotiated = loaded === undefined ? await loadManifest(client) : loaded;
  if (!negotiated) {
    curated.load(new Set(["all"]));
    return;
  }
  const { catalog, usingSnapshot } = negotiated;
  // A bundled snapshot only shows the tools. Each call first finds the
  // operation in the live instance's manifest and runs that binding.
  const liveBinding = async (operationId: string) => {
    const manifest = await client.getManifest().catch((error: unknown) => {
      // Signed out, this server couldn't tell that the instance is too old to
      // publish its tools. Only a new start can load the ones that work there.
      if (error instanceof ApiError && error.status === 404)
        throw new Error(
          "This InfraCodebase instance needs a different set of tools, which load when the server starts. Ask the user to restart or reconnect this MCP server, then try again.",
        );
      throw error;
    });
    const live = decodeManifest(manifest).tools.find(
      (tool) => tool.operation_id === operationId,
    );
    if (!live) throw new Error("This operation is unavailable on the connected instance.");
    return prepare(live, client);
  };
  const operations = catalog.tools.map((entry) => {
    const op = prepare(entry, client);
    if (!usingSnapshot) return op;
    return {
      ...op,
      async invoke(args: Args, options?: Parameters<typeof op.invoke>[1]) {
        return (await liveBinding(entry.operation_id)).invoke(args, options);
      },
      async execute(args: Args) {
        try {
          return (await liveBinding(entry.operation_id)).execute(args);
        } catch (error) {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: error instanceof Error ? error.message : String(error),
              },
            ],
          };
        }
      },
    };
  });
  // INFRACODEBASE_CATALOG=operations keeps one tool per operation even when the
  // instance publishes grouped tools, for scripts that check every operation.
  if (catalog.grouped_tools?.length && process.env.INFRACODEBASE_CATALOG !== "operations") {
    registerGroupedCatalog(server, {
      catalog: {
        grouped_tools: catalog.grouped_tools,
        hand_written_tools: catalog.hand_written_tools ?? [],
        by_id: catalog.by_id ?? [],
        legacy_aliases: catalog.legacy_aliases ?? [],
        toolsets: catalog.toolsets ?? {},
        toolset_instructions: catalog.toolset_instructions ?? {},
      },
      operations,
      known: snapshot.tools as unknown as Tool[],
      registered,
      curated,
      listRoots,
      enabled: initialToolsets(),
    });
    return;
  }
  const supportsDiagrams = ["diagrams.render", "diagrams.validate", "diagrams.layout"].every((id) =>
    operations.some((o) => o.tool.operation_id === id),
  );
  const enabled = initialToolsets();
  // Curated tools supply the context, setup, compliance and workflow entries in
  // the default catalog. These two generated tools complete it alongside the
  // three discovery controls. Other core operations remain callable by ID.
  const defaultThinTools = new Set(["search", "check_permissions"]);
  function loadTools() {
    curated.load(enabled, {
      known: new Set(snapshot.tools.map((t) => t.name)),
      available: new Set(usingSnapshot ? [] : operations.map((o) => o.tool.name)),
      schemas: new Map(operations.map(({ tool }) => [tool.name, tool])),
      requiredKeys: new Set(
        operations
          .filter(
            (o) =>
              Array.isArray(o.tool.inputSchema.required) &&
              o.tool.inputSchema.required.includes("request_id"),
          )
          .map((o) => o.tool.name),
      ),
    });
    for (const { tool, input, wireOutput, execute } of operations) {
      if (
        registered.has(tool.name) ||
        tool.returns_secret ||
        (tool.toolset === "preview" && !enabled.has("preview")) ||
        (!enabled.has("all") &&
          (!enabled.has(tool.toolset) ||
            (tool.toolset === "core" && !defaultThinTools.has(tool.name))))
      )
        continue;
      server.registerTool(
        tool.name,
        {
          description: tool.description,
          inputSchema: input,
          outputSchema: wireOutput,
          annotations: tool.annotations,
        },
        (args, extra) => withAgentSession(extra?._meta, () => execute(args)),
      );
      registered.add(tool.name);
    }
    if ((enabled.has("all") || enabled.has("diagrams")) && supportsDiagrams) {
      registerLocalDiagrams(server, registered, listRoots, async (id, args) =>
        operations.find((o) => o.tool.operation_id === id)!.execute(args),
      );
    }
  }
  loadTools();
  server.registerTool(
    "search_operations",
    {
      description:
        "List the toolsets and operations available to this credential, or search by name, operation ID and keywords. Use this before calling an unfamiliar operation. A matching row gives its input schema, examples when available, permission and loading status. Follow next_cursor with the same query. Use call_operation with the selected ID. Discovery makes no changes.",
      inputSchema: {
        query: z.string().max(250).optional(),
        cursor: z.string().optional(),
        limit: z.number().int().min(1).max(12).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ query, cursor, limit = 6 }) => {
      const term = query?.trim().toLowerCase() ?? "";
      if (!term) {
        const toolsets = new Map<string, { toolset: string; enabled: boolean; tools: string[] }>();
        for (const { tool } of operations) {
          if (tool.returns_secret) continue;
          const group = toolsets.get(tool.toolset) ?? {
            toolset: tool.toolset,
            enabled: enabled.has(tool.toolset) || enabled.has("all"),
            tools: [],
          };
          group.tools.push(tool.name);
          toolsets.set(tool.toolset, group);
        }
        const groups = [...toolsets.values()];
        return {
          content: [{ type: "text", text: JSON.stringify(groups) }],
          structuredContent: { toolsets: groups },
        };
      }
      const words = term.split(/[\s._-]+/).filter(Boolean);
      function relevance(tool: Tool) {
        if (tool.name === term || tool.operation_id === term) return 100;
        const names = [tool.name, tool.operation_id, tool.toolset].join(" ").toLowerCase();
        const all = names + " " + tool.description.toLowerCase();
        if (!words.length || !words.every((word) => all.includes(word))) return 0;
        return 1 + words.filter((word) => names.includes(word)).length;
      }
      const matches = operations
        .map(({ tool }) => ({ tool, rank: relevance(tool) }))
        .filter((match) => match.rank > 0)
        .sort((a, b) => b.rank - a.rank || a.tool.operation_id.localeCompare(b.tool.operation_id));
      const start = cursor ? matches.findIndex(({ tool }) => tool.operation_id === cursor) + 1 : 0;
      if (cursor && !start)
        return {
          isError: true,
          content: [
            { type: "text", text: "Search again with the same query and its returned cursor." },
          ],
        };
      const page = matches
        .slice(start, start + limit)
        .map(
          ({
            tool: {
              name,
              operation_id,
              inputSchema,
              toolset,
              permission,
              description,
              examples,
              returns_secret,
            },
          }) => ({
            name,
            operation_id,
            inputSchema,
            toolset,
            permission,
            description,
            ...(examples && { examples }),
            loaded: registered.has(name),
            ...(returns_secret && { available: false, reason: SECRET_REFUSAL_MESSAGE }),
          }),
        );
      const next = start + page.length < matches.length ? page.at(-1)?.operation_id : null;
      const content = [{ type: "text" as const, text: JSON.stringify(page) }];
      if (next)
        content.push({
          type: "text",
          text: "More operations match. Repeat this search with cursor " + next + ".",
        });
      return { content, structuredContent: { data: page, next_cursor: next } };
    },
  );
  server.registerTool(
    "call_operation",
    {
      description:
        "Call an operation from this instance without loading another toolset. Use search_operations first to select the exact operation ID, inspect the input schema and read its permission and effect. Pass its named arguments unchanged and retain the original request ID on a retry. The underlying operation checks the current credential and target. Follow the returned next instruction.",
      inputSchema: z
        .object({ operation_id: z.string(), arguments: z.record(z.string(), z.unknown()) })
        .meta({
          examples: [
            {
              operation_id: "workspaces.get",
              arguments: { workspace_id: "selected-workspace-id" },
            },
          ],
        }),
    },
    async ({ operation_id, arguments: args }, extra) => {
      const operation = operations.find(({ tool }) => tool.operation_id === operation_id);
      if (!operation)
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Unknown operation. Use search_operations to find an available ID.",
            },
          ],
        };
      return withAgentSession(extra?._meta, () => operation.execute(args));
    },
  );
  server.registerTool(
    "enable_toolsets",
    {
      description:
        "Load additional groups of tools for the current MCP session. Use search_operations first to see the available toolset names and choose the ones relevant to the task. Loading a group changes which tools the client can list. Each call still checks the current credential and target. If the client caches its tool list, use call_operation with the discovered ID.",
      inputSchema: { toolsets: z.array(z.string()).min(1) },
    },
    async ({ toolsets }) => {
      const known = new Set([
        "all",
        ...curated.known,
        ...operations.map(({ tool }) => tool.toolset),
      ]);
      const unknown = toolsets.filter((t) => !known.has(t));
      if (unknown.length)
        return {
          isError: true,
          content: [{ type: "text", text: "Unknown toolsets: " + unknown.join(", ") }],
        };
      toolsets.forEach((t) => enabled.add(t));
      loadTools();
      return {
        content: [
          {
            type: "text",
            text:
              "Enabled " +
              toolsets.join(", ") +
              ". If your client keeps its original tool list, use call_operation or restart with INFRACODEBASE_TOOLSETS set." +
              toolsets
                .map((name) => catalog.toolset_instructions?.[name])
                .filter(Boolean)
                .map((text) => "\n" + text)
                .join(""),
          },
        ],
      };
    },
  );
  for (const name of ["enable_toolsets", "call_operation", "search_operations"])
    registered.add(name);
}
