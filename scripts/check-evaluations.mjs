import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";

const client = new Client({ name: "evaluation-acceptance", version: "1" });
const enterprise_id = process.env.TEST_EID;
const workspace_id = process.env.TEST_WID;
const evaluation_id = process.env.TEST_EVAL;
const target = { enterprise_id, workspace_id };
async function call(name, args) {
  const result = await client.callTool({ name, arguments: args });
  assert(!result.isError, result.content[0]?.text);
  return result.structuredContent;
}
try {
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ["dist/index.js"],
    env: { ...process.env, INFRACODEBASE_TOOLSETS:"core", INFRACODEBASE_MCP_ANALYTICS:"0", INFRACODEBASE_OTEL_ENABLED:"0" }, stderr:"ignore",
  }));
  await call("enable_toolsets", {toolsets:["compliance_admin"]});
  const page = await call("list_compliance_evaluations", {...target,limit:1});
  assert.equal(page.data[0].id,evaluation_id);
  const denied = await client.callTool({name:"cancel_compliance_evaluation",arguments:{...target,workspace_id:process.env.TEST_OTHER_WID,evaluation_id}});
  assert(denied.isError);
  const cancelled = await call("cancel_compliance_evaluation",{...target,evaluation_id});
  assert.equal(cancelled.lifecycle,"cancelled");
  assert.equal((await call("cancel_compliance_evaluation",{...target,evaluation_id})).id,evaluation_id);
  const scores = await call("get_compliance_score_history",{enterprise_id,range:"7d"});
  assert.equal(scores.history.length,8);
  const graph = await call("get_compliance_commit_graph",target);
  assert.equal(graph.nodes[0].subject,"Graph from the candidate");
  assert.deepEqual(graph.edges,[]);
} finally {
  await client.close();
}
