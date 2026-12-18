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
    // Spec 6.1: twenty tools by default.
    const core = (await client.listTools()).tools;
    const inCore = [
      ...snapshot.grouped_tools.filter((t) => t.toolset === "core"),
      ...snapshot.hand_written_tools.filter((t) => t.toolset === "core"),
    ].map((t) => t.name);
    expect(core.map((t) => t.name).sort()).toEqual(inCore.sort());
    expect(core.length).toBe(20);

    // "all" loads every toolset but the opt-in ones (workspace_code, legacy).
    await client.callTool({ name: "enable_toolsets", arguments: { toolsets: ["all"] } });
    const { tools } = await client.listTools();
    const optIn = new Set(Object.entries(snapshot.toolsets).filter(([, t]) => !t.in_all).map(([name]) => name));
    const expected = [...snapshot.grouped_tools, ...snapshot.hand_written_tools].filter((t) => !optIn.has(t.toolset));
    expect(tools.map((t) => t.name).sort()).toEqual(expected.map((t) => t.name).sort());
    const grouped = new Set(snapshot.grouped_tools.map((t) => t.name));
    for (const t of tools) {
      expect(t.annotations?.title, t.name).toBeTruthy();
      expect(t.description?.length, t.name).toBeGreaterThanOrEqual(grouped.has(t.name) ? 400 : 200);
      expect(t.description?.length, t.name).toBeLessThanOrEqual(900);
      const examples = t.inputSchema.examples as Record<string, unknown>[] | undefined;
      for (const ex of examples ?? [])
        expect(z.fromJSONSchema(t.inputSchema as never).safeParse(ex).success, t.name + " " + JSON.stringify(ex)).toBe(true);
    }
  } finally {
    await client.close();
    await server.close();
  }
});
