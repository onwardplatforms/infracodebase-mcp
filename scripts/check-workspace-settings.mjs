import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";

const client = new Client({ name: "workspace-settings-acceptance", version: "1" });
try {
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["dist/index.js"],
      env: {
        ...process.env,
        INFRACODEBASE_TOOLSETS: "workspace_admin",
        INFRACODEBASE_MCP_ANALYTICS: "0",
        INFRACODEBASE_OTEL_ENABLED: "0",
      },
      stderr: "ignore",
    }),
  );
  const target = { enterprise_id: process.env.TEST_EID, workspace_id: process.env.TEST_WID };
  const call = (name, args) => client.callTool({ name, arguments: { ...target, ...args } });
  const read = await call("get_workspace", {});
  assert(!read.isError, read.content[0]?.text);
  const { etag } = read.structuredContent;
  assert.equal(typeof etag, "string");
  const tool = (await client.listTools()).tools.find((t) => t.name === "update_workspace");
  assert(tool.inputSchema.required.includes("etag"));
  const newDescription = "Saved through the packaged workspace tool";
  const updated = await call("update_workspace", { description: newDescription, etag });
  assert(!updated.isError, updated.content[0]?.text);
  assert.equal(updated.structuredContent.description, newDescription);
  const stale = await call("update_workspace", { description: "Earlier draft", etag });
  assert(stale.isError);
  assert.equal(stale.structuredContent.code, "resource_changed");
  assert.equal(
    (await call("get_workspace", {})).structuredContent.etag,
    updated.structuredContent.etag,
  );
} finally {
  await client.close();
}
