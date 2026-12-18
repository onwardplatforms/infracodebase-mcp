import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";

for (const token of [process.env.TEST_VIEWER, process.env.INFRACODEBASE_TOKEN]) {
  const client = new Client({ name: "repository-acceptance", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: ["dist/index.js"],
      env: { ...process.env, INFRACODEBASE_TOKEN: token, INFRACODEBASE_TOOLSETS: "workspace_admin", INFRACODEBASE_MCP_ANALYTICS: "0", INFRACODEBASE_OTEL_ENABLED: "0" },
      stderr: "ignore",
    }));
    const call = (name, args = {}) => client.callTool({ name, arguments: {
      enterprise_id: process.env.TEST_EID, workspace_id: process.env.TEST_WID, ...args,
    }});
    const value = r => { assert(!r.isError, r.content[0]?.text); return r.structuredContent ?? JSON.parse(r.content[0].text); };
    const empty = value(await call("get_workspace_repository_state"));
    assert.equal(empty.repository, null);
    const link = (repo_path, etag) => call("link_workspace_to_repo", { connection_id: process.env.TEST_CONNECTION, repo_path, branch: "main", etag });
    const first = await link("team/first", empty.etag);
    if (token === process.env.TEST_VIEWER) { assert(first.isError); continue; }
    assert(!first.isError, first.content[0]?.text);
    const reviewed = value(await call("get_workspace_repository"));
    assert.equal(reviewed.path, "team/first");
    assert((await link("team/second", empty.etag)).isError);
    const second = await link("team/second", reviewed.etag);
    assert(!second.isError, second.content[0]?.text);
    const current = value(await call("get_workspace_repository_state"));
    assert.equal(current.repository.path, "team/second");
    assert((await call("disconnect_workspace_repository", { etag: reviewed.etag })).isError);
    const removed = await call("disconnect_workspace_repository", { etag: current.etag });
    assert(!removed.isError, removed.content[0]?.text);
    assert.equal(value(await call("get_workspace_repository_state")).repository, null);
  } finally { await client.close(); }
}
