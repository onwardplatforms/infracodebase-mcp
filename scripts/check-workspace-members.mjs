import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";

const client = new Client({ name: "direct-membership-check", version: "1" });
try {
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ["dist/index.js"],
    stderr: "ignore",
    env: { ...process.env, INFRACODEBASE_TOOLSETS: "access", INFRACODEBASE_MCP_ANALYTICS: "0", INFRACODEBASE_OTEL_ENABLED: "0" },
  }));
  const scope = { enterprise_id: process.env.TEST_EID, workspace_id: process.env.TEST_WID };
  const person = { ...scope, user_id: process.env.TEST_UID };
  const tool = (name, args) => client.callTool({ name, arguments: args });
  async function call(name, args) {
    const result = await tool(name, args);
    assert(!result.isError, result.content[0]?.text);
    return result.structuredContent;
  }
  const before = await call("get_workspace_member", person);
  assert.equal(before.role, null);
  const added = await call("set_workspace_member", { ...person, etag: before.etag, role: "VIEWER" });
  assert.equal(added.role.name, "VIEWER");
  const list = await call("list_workspace_members", scope);
  assert(list.data.some(row => row.user.id === person.user_id && row.role.name === "VIEWER"));
  const edited = await call("set_workspace_member", { ...person, etag: added.etag, role: "EDITOR" });
  assert.equal((await tool("set_workspace_member", { ...person, etag: added.etag, role: null })).structuredContent.code, "resource_changed");
  const removed = await call("set_workspace_member", { ...person, etag: edited.etag, role: null });
  assert.equal(removed.role, null);
} finally {
  await client.close();
}
