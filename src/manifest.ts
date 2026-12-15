import {
  diagramResourceUri,
  registerDiagramView,
  registerLocalDiagrams,
} from "./local-diagrams.js";
import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ApiError, withAgentSession, type InfracodebaseClient } from "./client.js";
import snapshot from "./fixtures/manifest.json" with { type: "json" };
import { VERSION } from "./version.js";

const manifestHeader = z.object({
  schema_version: z.literal(1),
  min_package_version: z.string(),
  tools: z.array(z.unknown()),
  content_hash: z.string().regex(/^[0-9a-f]{64}$/),
});

const fieldMap = z.record(z.string(), z.string());
const manifestTool = z.object({
  operation_id: z.string().min(1),
  permission: z.string(),
  name: z.string().regex(/^[a-z][a-z0-9_]*$/),
  description: z.string(),
  toolset: z.string().min(1),
  view_id: z.string().optional(),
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

type Tool = z.infer<typeof manifestTool>;
type Args = Record<string, unknown>;

function bind(tool: Tool, args: Args) {
  const { binding } = tool;
  const path = binding.path.replace(/\{(\w+)\}/g, (_, key: string) => {
    const value = args[binding.path_args[key]];
    if (typeof value !== "string" || !value || value === "." || value === "..")
      throw new Error("Missing or invalid path argument: " + key);
    return encodeURIComponent(value);
  });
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

function prepare(tool: Tool, client: InfracodebaseClient) {
  const input = z.fromJSONSchema(tool.inputSchema);
  const output = tool.outputSchema && z.fromJSONSchema(tool.outputSchema);
  if (!(input instanceof z.ZodObject)) throw new Error("Expected an object input for " + tool.name);
  const wireOutput = output
    ? z.looseObject({}).meta({
        anyOf: [
          tool.outputSchema,
          {
            type: "object",
            properties: { code: { type: "string" }, message: { type: "string" } },
            required: ["code", "message"],
          },
        ],
      })
    : undefined;
  async function execute(raw: Args) {
    const keyField = tool.binding.header_args["Idempotency-Key"];
    const required =
      Array.isArray(tool.inputSchema.required) && tool.inputSchema.required.includes(keyField);
    const requestId = keyField
      ? (raw[keyField] ?? (required ? undefined : randomUUID()))
      : undefined;
    try {
      const args = input.parse(keyField ? { ...raw, [keyField]: requestId } : raw) as Args;
      const { path, headers, body } = bind(tool, args);
      const result = await client.callManifestResource(tool.binding.method, path, headers, body);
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
      return {
        structuredContent: data,
        content: [{ type: "text" as const, text: JSON.stringify(data) }],
        _meta: meta,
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
  return { tool, input, wireOutput, execute };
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
  return tools;
}

export async function registerManifestTools(
  server: McpServer,
  client: InfracodebaseClient,
  registered: Set<string>,
  curated: {
    known: Set<string>;
    load: (
      enabled: Set<string>,
      live?: { known: Set<string>; available: Set<string>; requiredKeys: Set<string> },
    ) => void;
  },
  listRoots: () => Promise<string[]> = async () => [],
) {
  let payload: unknown;
  let usingSnapshot = false;
  try {
    payload = await client.getManifest();
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      curated.load(new Set(["all"]));
      return;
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
  const operations = decodeManifest(payload).map((entry) => {
    const op = prepare(entry, client);
    if (!usingSnapshot) return op;
    return {
      ...op,
      async execute(args: Args) {
        try {
          const live = decodeManifest(await client.getManifest()).find(
            (tool) => tool.operation_id === entry.operation_id,
          );
          if (!live) throw new Error("This operation is unavailable on the connected instance.");
          return prepare(live, client).execute(args);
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
  const supportsDiagrams = ["diagrams.render", "diagrams.validate", "diagrams.layout"].every((id) =>
    operations.some((o) => o.tool.operation_id === id),
  );
  const shipsView =
    !usingSnapshot &&
    supportsDiagrams &&
    operations.some(
      (o) => o.tool.operation_id === "diagrams.render" && o.tool.view_id === "architecture_diagram",
    );
  const views = new Set<ReturnType<McpServer["registerTool"]>>();
  if (shipsView) {
    registerDiagramView(server);
    const previous = server.server?.oninitialized;
    if (server.server)
      server.server.oninitialized = () => {
        previous?.();
        attachViews();
      };
  }
  function attachViews() {
    const cap = server.server?.getClientCapabilities()?.extensions?.["io.modelcontextprotocol/ui"];
    if (
      !cap ||
      !("mimeTypes" in cap) ||
      !Array.isArray(cap.mimeTypes) ||
      !cap.mimeTypes.includes("text/html;profile=mcp-app")
    )
      return;
    for (const entry of views) entry.update({ _meta: { ui: { resourceUri: diagramResourceUri } } });
    views.clear();
  }
  const enabled = new Set([
    "core",
    ...(process.env.INFRACODEBASE_TOOLSETS ?? "").split(",").map((s) => s.trim()),
  ]);
  // Curated tools supply the context, setup, compliance and workflow entries in
  // the default catalog. These two generated tools complete it alongside the
  // three discovery controls. Other core operations remain callable by ID.
  const defaultThinTools = new Set(["search", "check_permissions"]);
  function loadTools() {
    curated.load(enabled, {
      known: new Set(snapshot.tools.map((t) => t.name)),
      available: new Set(usingSnapshot ? [] : operations.map((o) => o.tool.name)),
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
        (!enabled.has("all") &&
          (!enabled.has(tool.toolset) ||
            (tool.toolset === "core" && !defaultThinTools.has(tool.name))))
      )
        continue;
      const entry = server.registerTool(
        tool.name,
        {
          description: tool.description,
          inputSchema: input,
          outputSchema: wireOutput,
          annotations: tool.annotations,
        },
        (args, extra) => withAgentSession(extra?._meta, () => execute(args)),
      );
      if (shipsView && tool.operation_id === "diagrams.render") views.add(entry);
      registered.add(tool.name);
    }
    if ((enabled.has("all") || enabled.has("diagrams")) && supportsDiagrams) {
      const entries = registerLocalDiagrams(server, registered, listRoots, async (id, args) =>
        operations.find((o) => o.tool.operation_id === id)!.execute(args),
      );
      if (shipsView) for (const entry of entries) views.add(entry);
    }
    if (shipsView) attachViews();
  }
  loadTools();
  server.registerTool(
    "search_operations",
    {
      description: "Find available operations and their required inputs by keyword.",
      inputSchema: { query: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ query }) => {
      const term = query?.toLowerCase() ?? "";
      const matches = operations
        .map(({ tool }) => tool)
        .filter((t) =>
          [t.name, t.operation_id, t.toolset, t.description].some((s) =>
            s.toLowerCase().includes(term),
          ),
        )
        .map(({ name, operation_id, inputSchema, toolset, permission }) => ({
          name,
          operation_id,
          inputSchema,
          toolset,
          permission,
          loaded: registered.has(name),
        }));
      return { content: [{ type: "text", text: JSON.stringify(matches) }] };
    },
  );
  server.registerTool(
    "call_operation",
    {
      description: "Call an operation by its ID and arguments from search_operations.",
      inputSchema: { operation_id: z.string(), arguments: z.record(z.string(), z.unknown()) },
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
      description: "Load additional toolsets for this MCP session.",
      inputSchema: { toolsets: z.array(z.string()).min(1) },
    },
    async ({ toolsets }) => {
      const known = new Set([...curated.known, ...operations.map(({ tool }) => tool.toolset)]);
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
              ". If your client keeps its original tool list, use call_operation or restart with INFRACODEBASE_TOOLSETS set.",
          },
        ],
      };
    },
  );
  for (const name of ["enable_toolsets", "call_operation", "search_operations"])
    registered.add(name);
}
