import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";
for (const name of [
  "TEST_EID",
  "TEST_IDS",
  "TEST_HIDDEN",
  "INFRACODEBASE_TOKEN",
  "INFRACODEBASE_API_URL",
]) {
  assert(process.env[name], "Set " + name + " using the paired workspace fixture");
}
// Optional compatibility check against a pinned, separately installed release.
if (process.env.PREVIOUS_MCP_BIN) {
  const previous = new Client({ name: "published-package-acceptance", version: "1" });
  try {
    await previous.connect(new StdioClientTransport({
      command: process.execPath,
      args: [process.env.PREVIOUS_MCP_BIN],
      env: { ...process.env, INFRACODEBASE_MCP_ANALYTICS: "0", INFRACODEBASE_OTEL_ENABLED: "0" },
      stderr: "ignore",
    }));
    assert((await previous.listTools()).tools.some(tool => tool.name === "list_workspaces"));
    const result = await previous.callTool({ name: "list_workspaces", arguments: { enterprise_id: process.env.TEST_EID } });
    assert(!result.isError, result.content[0].text);
    const page = JSON.parse(result.content[0].text);
    assert.deepEqual(page.data.map(item => item.id).sort(), process.env.TEST_IDS.split(",").sort());
    assert.equal(page.truncated, false);
    console.log("Published package listed exactly the authorized workspaces.");
  } finally {
    await previous.close();
  }
}
const client = new Client({ name: "paired-acceptance", version: "1" });
try {
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["dist/index.js"],
      env: { ...process.env, INFRACODEBASE_MCP_ANALYTICS: "0", INFRACODEBASE_OTEL_ENABLED: "0" },
      stderr: "ignore",
    }),
  );
  const enabled = await client.callTool({
    name: "enable_toolsets",
    arguments: { toolsets: ["workspace_admin"] },
  });
  assert(!enabled.isError, enabled.content[0].text);
  const { tools } = await client.listTools();
  assert(tools.find((t) => t.name === "list_workspaces").inputSchema.properties.cursor);
  let cursor,
    ids = [];
  do {
    const r = await client.callTool({
      name: "list_workspaces",
      arguments: { enterprise_id: process.env.TEST_EID, limit: 1, ...(cursor ? { cursor } : {}) },
    });
    assert(!r.isError, r.content[0].text);
    const p = JSON.parse(r.content[0].text);
    ids.push(...p.data.map((x) => x.id));
    cursor = p.next_cursor;
    assert(ids.length <= 2);
  } while (cursor);
  assert.deepEqual(ids.sort(), process.env.TEST_IDS.split(",").sort());
  assert(
    tools.find((t) => t.name === "get_workspace"),
    "missing generated read",
  );
  const get = (workspace_id) =>
    client.callTool({
      name: "get_workspace",
      arguments: { enterprise_id: process.env.TEST_EID, workspace_id },
    });
  const got = await get(ids[0]);
  assert.equal(got.structuredContent.id, ids[0]);
  const bySlug = await client.callTool({name:"get_workspace",arguments:{enterprise_slug:got.structuredContent.enterprise.slug,workspace_slug:got.structuredContent.slug}});
  assert(!bySlug.isError,bySlug.content[0]?.text);
  assert.equal(bySlug.structuredContent.id,ids[0]);
  const byId = await client.callTool({name:"get_workspace",arguments:{workspace_id:ids[0]}});
  assert(!byId.isError,byId.content[0]?.text);
  assert.equal(byId.structuredContent.enterprise_id,process.env.TEST_EID);
  const denied = await get(process.env.TEST_HIDDEN);
  assert(denied.isError);
  assert.equal(denied.structuredContent.code, "workspace_out_of_token_scope");
  console.log(
    "stdio discovered cursor and returned exactly the two authorized workspaces across two pages",
  );
} finally {
  await client.close();
}
