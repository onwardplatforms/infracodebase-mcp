import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";

const client = new Client({ name: "ruleset-sync-acceptance", version: "1" });
try {
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["dist/index.js"],
      env: {
        ...process.env,
        INFRACODEBASE_TOOLSETS: "compliance_admin",
        INFRACODEBASE_MCP_ANALYTICS: "0",
        INFRACODEBASE_OTEL_ENABLED: "0",
      },
      stderr: "ignore",
    }),
  );
  const target = { enterprise_id: process.env.TEST_EID, workspace_id: process.env.TEST_WID };
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: { ...target, ...args } });
    assert(!r.isError, r.content[0]?.text);
    return r.structuredContent;
  };
  const key = { request_id: randomUUID(), source: "mcp" };
  const queued = await call("start_ruleset_sync", key);
  assert.equal(queued.lifecycle, "queued");
  assert.deepEqual(await call("start_ruleset_sync", key), queued);
  const review = { run_id: process.env.TEST_RUN };
  const page = await call("list_ruleset_syncs", { limit: 1 });
  assert.equal(page.data[0].id, queued.id);
  assert.equal(
    (await call("list_ruleset_syncs", { cursor: page.next_cursor, limit: 1 })).data[0].id,
    review.run_id,
  );
  const proposal = await call("get_ruleset_sync", review);
  assert.equal(proposal.lifecycle, "waiting");
  const enabling = proposal.changes.find((ch) => ch.eligible && ch.enabled);
  assert(enabling);
  const applied = await call("apply_ruleset_sync", {
    ...review,
    selected_change_ids: [enabling.id],
  });
  assert.equal(applied.status, "applied");
  assert.deepEqual(applied.selected_change_ids, [enabling.id]);
  assert.equal((await call("get_ruleset_sync", { ...review, wait: 2 })).lifecycle, "succeeded");
  assert.equal(
    (await call("dismiss_ruleset_sync", { run_id: process.env.TEST_DISMISS })).status,
    "dismissed",
  );
} finally {
  await client.close();
}
