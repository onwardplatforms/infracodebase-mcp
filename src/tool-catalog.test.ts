import { expect, it, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { InfracodebaseClient } from "./client.js";
import { registerManifestTools } from "./manifest.js";
import { curatedToolLoader } from "./tools/index.js";
import snapshot from "./fixtures/manifest.json" with { type: "json" };
import { z } from "zod";

it("publishes valid examples and reachable descriptions over the MCP protocol", async () => {
  const server = new McpServer({ name: "fixture", version: "1.0.0" });
  const client = new Client({ name: "catalog-check", version: "1.0.0" });
  const api = {
    getManifest: vi.fn().mockResolvedValue(snapshot),
  } as unknown as InfracodebaseClient;
  const registered = new Set<string>();
  const curated = curatedToolLoader(
    server,
    { client: api, workspaceEnterpriseMap: new Map() },
    registered,
  );
  await registerManifestTools(server, api, registered, curated);
  const [s, c] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(s), client.connect(c)]);
    const core = (await client.listTools()).tools;
    expect(core.length).toBeLessThanOrEqual(25);
    await client.callTool({ name: "enable_toolsets", arguments: { toolsets: ["all"] } });
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThanOrEqual(snapshot.tools.length);
    for (const t of tools) {
      expect(t.description?.length, t.name).toBeGreaterThanOrEqual(300);
      expect(t.description?.length, t.name).toBeLessThanOrEqual(600);
      const examples = t.inputSchema.examples as Record<string, unknown>[] | undefined;
      const nested = Object.values(t.inputSchema.properties ?? {}).some((p) =>
        JSON.stringify(p).includes('"object"'),
      );
      if (nested)
        expect(examples?.length ?? 0, t.name + " needs nested examples").toBeGreaterThan(0);
      for (const ex of examples ?? [])
        expect(z.fromJSONSchema(t.inputSchema).safeParse(ex).success, t.name).toBe(true);
    }
  } finally {
    await client.close();
    await server.close();
  }
});
