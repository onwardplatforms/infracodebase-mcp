import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";

const {
  TEST_EID: enterprise_id,
  TEST_RID: ruleset_id,
  INFRACODEBASE_API_URL: base,
  INFRACODEBASE_TOKEN: token,
} = process.env;
assert(
  enterprise_id && ruleset_id && base && token,
  "Provide the paired ruleset fixture and its editor credential.",
);
const client = new Client({ name: "ruleset-editor-acceptance", version: "1" });
try {
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["dist/index.js"],
      env: { ...process.env, INFRACODEBASE_MCP_ANALYTICS: "0", INFRACODEBASE_TOOLSETS: "core" },
    }),
  );
  const target = { enterprise_id, ruleset_id };
  const discover = await client.callTool({
    name: "search_operations",
    arguments: { query: "enterprise_rulesets.update" },
  });
  assert.equal(JSON.parse(discover.content[0].text)[0].loaded, false);
  const read = () =>
    client.callTool({
      name: "call_operation",
      arguments: { operation_id: "enterprise_rulesets.get", arguments: target },
    });
  const original = await read();
  assert.equal(original.structuredContent.title, "Original");
  const slugRead = await client.callTool({name:"call_operation",arguments:{operation_id:"enterprise_rulesets.get",arguments:{enterprise_id,ruleset_slug:original.structuredContent.slug}}});
  assert(!slugRead.isError,slugRead.content[0]?.text);
  assert.equal(slugRead.structuredContent.id,ruleset_id);
  const originalTag = original.structuredContent.etag;
  assert.ok(originalTag);
  const concurrent = await fetch(
    new URL("/api/enterprises/" + enterprise_id + "/rulesets/" + ruleset_id, base),
    {
      method: "PATCH",
      headers: {
        "sec-fetch-site": "same-origin",
        "Content-Type": "application/json",
        "If-Match": originalTag,
      },
      body: JSON.stringify({ title: "Concurrent edit" }),
    },
  );
  assert.equal(concurrent.status, 200);
  const enable = await client.callTool({
    name: "enable_toolsets",
    arguments: { toolsets: ["ruleset_authoring"] },
  });
  assert(!enable.isError);
  const create=(extra={})=>client.callTool({name:"create_enterprise_ruleset",arguments:{enterprise_id,title:"Paired replay",...extra}});
  const requestId=randomUUID();
  await create({request_id:requestId}); // The caller lost this response after the mutation committed.
  const replay=await create({request_id:requestId});
  assert(!replay.isError);
  assert.equal(replay._meta.request_id,requestId);
  assert.equal(replay.structuredContent.title,"Paired replay");
  const mismatch=await create({request_id:requestId,title:"A different request"});
  assert.equal(mismatch.structuredContent.code,"idempotency_key_reused");
  const edit = (title, etag) =>
    client.callTool({ name: "update_enterprise_ruleset",_meta:{agent_session_id:"paired-ruleset-editor"}, arguments: { ...target, title, etag } });
  const stale = await edit("Stale edit", originalTag);
  assert(stale.isError);
  assert.equal(stale.structuredContent.code, "resource_changed");
  assert.equal(stale.structuredContent.details.current.title, "Concurrent edit");
  const current = await read();
  const saved = await edit("Accepted fresh edit", current.structuredContent.etag);
  assert.equal(saved.structuredContent.title, "Accepted fresh edit");
  assert.notEqual(saved.structuredContent.etag, current.structuredContent.etag);
  const enabledGroups = await client.callTool({ name: "enable_toolsets", arguments: { toolsets: ["workspace_admin"] } });
  assert(!enabledGroups.isError, enabledGroups.content[0].text);
  const callGroup = (name, args) => client.callTool({ name, arguments: { enterprise_id, ...args } });
  const group = await callGroup("create_workspace_group", { name: "Paired group", request_id: randomUUID() });
  assert(!group.isError, group.content[0].text);
  const group_id = group.structuredContent.id;
  const before = await callGroup("get_workspace_group", { group_id });
  const changed = await callGroup("update_workspace_group", { group_id, etag: before.structuredContent.etag, name: "Updated paired group" });
  assert.equal(changed.structuredContent.name, "Updated paired group");
  const duplicate = await callGroup("update_workspace_group", { group_id, etag: before.structuredContent.etag, name: "Stale edit" });
  assert.equal(duplicate.structuredContent.code, "resource_changed");
  const removed = await callGroup("delete_workspace_group", { group_id });
  assert(!removed.isError, removed.content[0]?.text);
} finally {
  await client.close();
}
