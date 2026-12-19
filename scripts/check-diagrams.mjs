import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";
const root = await mkdtemp(join(tmpdir(), "icb-diagram-"));
const client = new Client(
  { name: "diagram-acceptance", version: "1" },
  {
    capabilities: {
      roots: {},
      extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } },
    },
  },
);
client.setRequestHandler(ListRootsRequestSchema, async () => ({
  roots: [{ uri: pathToFileURL(root).href }],
}));
try {
  execFileSync("git", ["init", "-b", "architecture", root]);
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["dist/index.js"],
      env: {
        ...process.env,
        INFRACODEBASE_TOOLSETS: "core",
        INFRACODEBASE_MCP_ANALYTICS: "0",
        INFRACODEBASE_OTEL_ENABLED: "0",
      },
      stderr: "ignore",
    }),
  );
  const core = await client.listTools();
  assert(core.tools.length <= 25, "Core advertises " + core.tools.length + " tools");
  assert(!core.tools.some((t) => t.name === "show_local_diagram"));
  const enabled = await client.callTool({
    name: "enable_toolsets",
    arguments: { toolsets: ["diagrams"] },
  });
  assert(!enabled.isError, enabled.content[0].text);
  const target = {
    enterprise_id: process.env.TEST_EID,
    workspace_id: process.env.TEST_WID,
    path: ".infracodebase/storage.json",
  };
  const diagram = {
    name: "Storage access",
    nodes: [
      { id: "api", label: "API" },
      { id: "storage", label: "Storage" },
    ],
    edges: [{ id: "reads", source: "api", target: "storage", label: "reads" }],
  };
  const invoke = (name, extra) => client.callTool({ name, arguments: { ...target, ...extra } });
  const created = await invoke("create_local_diagram", { diagram });
  assert(!created.isError, created.content[0].text);
  assert(created.content[0].text.includes("push architecture"));
  assert(created.content.some((c) => c.type === "image" && c.mimeType === "image/png"));
  assert(created.structuredContent.web_url.endsWith("diagram=.infracodebase%2Fstorage.json"));
  const file = join(root, target.path);
  assert.equal(JSON.parse(await readFile(file, "utf8")).nodes[1].label, "Storage");
  const viewed = await invoke("show_local_diagram", {});
  assert.equal(viewed.structuredContent.digest, created.structuredContent.digest);
  const changed = { ...viewed.structuredContent.diagram, name: "Updated topology", nodes: viewed.structuredContent.diagram.nodes.map(n => n.id === "storage" ? {...n,label:"Archive storage"} : n) };
  const update = await invoke("update_local_diagram", {
    expected_digest: viewed.structuredContent.digest,
    diagram: changed,
  });
  assert(!update.isError, update.content[0].text);
  const stale = await invoke("update_local_diagram", {
    expected_digest: viewed.structuredContent.digest,
    diagram,
  });
  assert(stale.isError);
  const denied = await invoke("update_local_diagram", {
    workspace_id: process.env.TEST_HIDDEN,
    expected_digest: update.structuredContent.digest,
    diagram,
  });
  assert(denied.isError);
  assert.equal(JSON.parse(await readFile(file, "utf8")).name, "Updated topology");
  const contest = await Promise.all(
    ["First concurrent writer", "Second concurrent writer"].map((name) =>
      invoke("update_local_diagram", {
        expected_digest: update.structuredContent.digest,
        diagram: { ...changed, name },
      }),
    ),
  );
  assert.equal(contest.filter((r) => !r.isError).length, 1);
  const winner = contest.find((r) => !r.isError);
  assert.equal(
    JSON.parse(await readFile(file, "utf8")).name,
    winner.structuredContent.diagram.name,
  );
  const tool = (await client.listTools()).tools.find((t) => t.name === "show_local_diagram");
  assert.equal(tool._meta?.ui,undefined);
  assert.equal(created.content.find(c=>c.type==="image").data,viewed.content.find(c=>c.type==="image").data);
  assert.notEqual(created.content.find(c=>c.type==="image").data,update.content.find(c=>c.type==="image").data);
  const plain = new Client(
    { name: "image-only-client", version: "1" },
    { capabilities: { roots: {} } },
  );
  plain.setRequestHandler(ListRootsRequestSchema, async () => ({
    roots: [{ uri: pathToFileURL(root).href }],
  }));
  try {
    await plain.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ["dist/index.js"],
        env: {
          ...process.env,
          INFRACODEBASE_TOOLSETS: "diagrams",
          INFRACODEBASE_MCP_ANALYTICS: "0",
          INFRACODEBASE_OTEL_ENABLED: "0",
        },
        stderr: "ignore",
      }),
    );
    const list = await plain.listTools();
    assert.equal(list.tools.find((t) => t.name === "show_local_diagram")._meta?.ui, undefined);
    const fallback = await plain.callTool({ name: "show_local_diagram", arguments: target });
    assert(!fallback.isError);
    assert(fallback.content.some((c) => c.type === "image" && c.mimeType === "image/png"));
    assert(fallback.structuredContent.web_url.endsWith("diagram=.infracodebase%2Fstorage.json"));
  } finally {
    await plain.close();
  }
  console.log(
    "Created, rendered, revised and protected a local diagram through the stdio package.",
  );
} finally {
  await client.close();
  await rm(root, { recursive: true, force: true });
}
