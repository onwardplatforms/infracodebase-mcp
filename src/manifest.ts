import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ApiError, type InfracodebaseClient } from "./client.js";
import { VERSION } from "./version.js";

const manifestHeader = z.object({
  schema_version: z.literal(1),
  min_package_version: z.string(),
  tools: z.array(z.unknown()),
});

const fieldMap = z.record(z.string(), z.string());
const readTool = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_]*$/),
  description: z.string(),
  toolset: z.literal("core"),
  inputSchema: z.record(z.string(), z.unknown()),
  outputSchema: z.record(z.string(), z.unknown()),
  annotations: z.object({ readOnlyHint: z.literal(true) }),
  binding: z.object({
    method: z.literal("GET"),
    path: z.string().regex(/^\/(?:[A-Za-z0-9_-]+|\{\w+\})(?:\/(?:[A-Za-z0-9_-]+|\{\w+\}))*$/),
    path_args: fieldMap,
    query_args: fieldMap,
    header_args: z.object({}).strict(),
    body_args: z.object({}).strict(),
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

export async function registerManifestReads(
  server: McpServer,
  client: InfracodebaseClient,
  registered: Set<string>,
) {
  let payload: unknown;
  try {
    payload = await client.getManifest();
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return;
    throw error;
  }
  const manifest = manifestHeader.parse(payload);
  if (!supportsVersion(manifest.min_package_version))
    throw new Error("Upgrade the MCP package to use this instance's tool manifest.");
  for (const entry of manifest.tools) {
    const parsed = readTool.safeParse(entry);
    if (!parsed.success || registered.has(parsed.data.name)) continue;
    const tool = parsed.data;
    const input = z.fromJSONSchema(tool.inputSchema);
    const output = z.fromJSONSchema(tool.outputSchema);
    if (!(input instanceof z.ZodObject) || !(output instanceof z.ZodObject))
      throw new Error("Expected an object schema for " + tool.name);
    // Some clients validate structuredContent even when isError is true.
    const wireOutput = z
      .looseObject({})
      .meta({
        anyOf: [
          tool.outputSchema,
          {
            type: "object",
            properties: { code: { type: "string" }, message: { type: "string" } },
            required: ["code", "message"],
          },
        ],
      });
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: input,
        outputSchema: wireOutput,
        annotations: tool.annotations,
      },
      async (args: Record<string, unknown>) => {
        try {
          const path = tool.binding.path.replace(/\{(\w+)\}/g, (_, field: string) => {
            const value = args[tool.binding.path_args[field]];
            if (typeof value !== "string" || !value || value === "." || value === "..")
              throw new Error("Invalid path argument for " + field);
            return encodeURIComponent(value);
          });
          const query = new URLSearchParams();
          for (const [key, arg] of Object.entries(tool.binding.query_args)) {
            if (args[arg] !== undefined) query.set(key, String(args[arg]));
          }
          const data = await client.readManifestResource(path + (query.size ? "?" + query : ""));
          output.parse(data);
          return {
            structuredContent: data,
            content: [{ type: "text", text: JSON.stringify(data) }],
          };
        } catch (error) {
          return {
            isError: true,
            content: [
              { type: "text", text: error instanceof Error ? error.message : String(error) },
            ],
            ...(error instanceof ApiError &&
              error.errorResponse?.code && { structuredContent: error.errorResponse }),
          };
        }
      },
    );
    registered.add(tool.name);
  }
}
