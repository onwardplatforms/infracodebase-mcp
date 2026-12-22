import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";

const client = new Client({ name: "coverage-plan-check", version: "1" });
try {
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ["dist/index.js"], stderr: "ignore",
    env: { ...process.env, INFRACODEBASE_TOOLSETS: "compliance_admin", INFRACODEBASE_MCP_ANALYTICS: "0", INFRACODEBASE_OTEL_ENABLED: "0" },
  }));
  async function call(name, args) {
    const result = await client.callTool({ name, arguments: { enterprise_id: process.env.TEST_EID, workspace_id: process.env.TEST_WID, ...args } });
    assert(!result.isError, result.content[0]?.text);
    return result.structuredContent;
  }
  const original = JSON.parse(process.env.TEST_ORIGINAL);
  const retry = await call("plan_workspace_coverage", { request_id: process.env.TEST_KEY });
  assert.deepEqual(retry, original);
  const read = await call("get_coverage_plan_run", { run_id: original.id });
  assert.equal(read.status, "completed");
  assert(read.plan.adds.some(entry => entry.evidence.length));
  const latest = await call("get_latest_coverage_plan", { commit_sha: original.commit_sha });
  assert.equal(latest.id, original.id);
} finally {
  await client.close();
}
