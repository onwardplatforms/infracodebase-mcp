import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";

const client = new Client({ name: "notification-acceptance", version: "1" });
try {
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ["dist/index.js"], stderr: "ignore",
    env: { ...process.env, INFRACODEBASE_TOOLSETS: "access", INFRACODEBASE_MCP_ANALYTICS: "0", INFRACODEBASE_OTEL_ENABLED: "0" },
  }));
  async function call(name, args = {}) {
    const result = await client.callTool({ name, arguments: args });
    assert(!result.isError, result.content[0]?.text);
    return result.structuredContent;
  }
  const page = await call("list_notifications", { unread: "true" });
  assert.equal(page.data.length, 1);
  const target = { notification_id: page.data[0].id };
  const n = await call("get_notification", target);
  assert(!JSON.stringify(n).includes("private-accept"));
  assert.equal((await call("set_notification_read_state", { ...target, read: true, etag: n.etag })).read, true);
  assert.equal((await call("list_notifications", { unread: "true" })).data.length, 0);
  const prefs = await call("get_notification_preferences");
  const next = await call("set_notification_preferences", { team_notifications: false, etag: prefs.etag });
  assert.equal(next.team_notifications, false);
  assert.equal(next.workspace_invites, true);
} finally {
  await client.close();
}
