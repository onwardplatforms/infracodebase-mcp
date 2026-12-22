import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";

for (const [role, token] of [
  ["reviewer", process.env.TEST_READER],
  ["owner", process.env.INFRACODEBASE_TOKEN],
]) {
  const client = new Client({ name: "conflict-audit-check", version: "1" });
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ["dist/index.js"],
        env: {
          ...process.env,
          INFRACODEBASE_TOKEN: token,
          INFRACODEBASE_TOOLSETS: "analytics,compliance_admin",
          INFRACODEBASE_MCP_ANALYTICS: "0",
          INFRACODEBASE_OTEL_ENABLED: "0",
        },
        stderr: "ignore",
      }),
    );
    const target = { enterprise_id: process.env.TEST_EID };
    const item = { conflict_id: process.env.TEST_CONFLICT };
    const call = (name, args = {}) =>
      client.callTool({
        name,
        arguments: { ...target, ...args },
        _meta: { agent_session_id: "conflict-audit-check" },
      });
    const result = async (name, args) => {
      const response = await call(name, args);
      assert(!response.isError, response.content[0]?.text);
      return response.structuredContent;
    };
    const conflicts = await result("list_enterprise_policy_conflicts", { status: "open" });
    assert(conflicts.data.some((row) => row.id === item.conflict_id && row.proved));
    if (role === "reviewer") {
      assert((await call("dismiss_enterprise_policy_conflict", item)).isError);
      assert((await call("export_audit_log")).isError);
      await result("search_audit_log", { limit: 1 });
      continue;
    }
    assert.equal((await result("dismiss_enterprise_policy_conflict", item)).status, "dismissed");
    assert.equal((await result("reopen_enterprise_policy_conflict", item)).status, "open");
    const promote = { ...item, kind: "policy", request_id: randomUUID() };
    const staged = await result("promote_enterprise_policy_conflict", promote);
    assert.equal(staged.status, "requested");
    assert(staged.staged_change_id);
    assert.deepEqual(await result("promote_enterprise_policy_conflict", promote), staged);
    const entries = await result("search_audit_log", {
      via_kind: "pat",
      query: "policy_conflict",
      limit: 1,
    });
    const next = await result("search_audit_log", {
      via_kind: "pat",
      query: "policy_conflict",
      limit: 1,
      cursor: entries.next_cursor,
    });
    assert.deepEqual(
      [entries.data[0].action, next.data[0].action],
      ["policy_conflict.reopen", "policy_conflict.dismiss"],
    );
    assert.equal(next.data[0].actor.via.agent_session_id, "conflict-audit-check");
    const ids = new Set([entries.data[0].id, next.data[0].id]);
    let cursor;
    const deadline = Date.now() + 30_000;
    while (ids.size && Date.now() < deadline) {
      const exported = await result("export_audit_log", { limit: 2, ...(cursor && { cursor }) });
      for (const event of exported.events) ids.delete(event.id);
      if (exported.events.length) {
        assert(exported.nextCursor && exported.nextCursor !== cursor);
        cursor = exported.nextCursor;
      }
      if (!exported.hasMore && ids.size) await new Promise(resolve => setTimeout(resolve, 750));
    }
    assert.equal(ids.size, 0);
  } finally {
    await client.close();
  }
}
