import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";

const client = new Client({ name: "workspace-git-acceptance", version: "1" });
try {
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ["dist/index.js"],
    env: { ...process.env, INFRACODEBASE_TOOLSETS: "workspace_admin", INFRACODEBASE_MCP_ANALYTICS: "0", INFRACODEBASE_OTEL_ENABLED: "0" },
    stderr: "inherit"
  }));
  async function call(name, args = {}) {
    const res = await client.callTool({ name, arguments: { enterprise_id: process.env.TEST_EID, workspace_id: process.env.TEST_WID, ...args } });
    assert(!res.isError, res.content[0]?.text);
    return res.structuredContent ?? JSON.parse(res.content[0].text);
  }
  assert.equal((await call("get_workspace_git_status")).etag, process.env.TEST_ETAG);
  assert.deepEqual((await call("list_workspace_git_branches")).data.map(b => b.name), ["main", "release"]);
  const page = await call("list_workspace_git_commits", { limit: 1 });
  assert.equal((await call("list_workspace_git_commits", { cursor: page.next_cursor })).data[0].sha, process.env.TEST_HEAD);
  const diff = await call("get_workspace_git_diff", { base_sha: process.env.TEST_BASE, head_sha: process.env.TEST_HEAD });
  assert(diff.redacted);
  assert.match(JSON.stringify(diff.patch), /REDACTED/);
} finally {
  await client.close();
}

const owner = new Client({ name: "workspace-git-writes", version: "1" });
try {
  await owner.connect(new StdioClientTransport({
    command: process.execPath, args: ["dist/index.js"],
    env: { ...process.env, INFRACODEBASE_TOKEN: process.env.TEST_OWNER, INFRACODEBASE_TOOLSETS:"workspace_admin", INFRACODEBASE_MCP_ANALYTICS:"0", INFRACODEBASE_OTEL_ENABLED:"0" }
  }));
  async function tool(name, args={}) {
    const result = await owner.callTool({name, arguments:{enterprise_id:process.env.TEST_EID,workspace_id:process.env.TEST_WID,...args}});
    assert(!result.isError, result.content[0]?.text);
    return result.structuredContent ?? JSON.parse(result.content[0].text);
  }
  const opts={name:"review-through-client",commit_sha:process.env.TEST_HEAD,etag:process.env.TEST_ETAG,idempotency_key:"packaged-branch"};
  const branch=await tool("create_workspace_git_branch",opts);
  assert.deepEqual(await tool("create_workspace_git_branch",opts),branch);
  const added=await tool("tag_workspace_git_commit",{name:"pilot-tag",commit_sha:opts.commit_sha,etag:branch.etag});
  assert.equal((await tool("list_workspace_git_tags")).data[0].name,"pilot-tag");
  const removed=await tool("remove_workspace_git_tag",{name:added.name,commit_sha:opts.commit_sha,etag:added.etag});
  assert.equal(removed.commit_sha,null);
  const review = await tool("get_workspace_git_status");
  const saved = await tool("commit_workspace_git_changes", {message:"Save through MCP",etag:review.etag,idempotency_key:"packaged-save"});
  assert.equal(saved.durability, "confirmed");
  const restored = await tool("restore_workspace_git_commit",{message:"Return to baseline",commit_sha:process.env.TEST_BASE,etag:saved.etag});
  assert.equal(restored.dirty,false);
  const switched = await tool("checkout_workspace_git_branch",{branch:"release",etag:restored.etag});
  assert.equal(switched.branch,"release");
} finally { await owner.close(); }
