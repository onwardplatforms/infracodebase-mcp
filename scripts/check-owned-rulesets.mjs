import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";

const client = new Client({ name: "ruleset-lifecycle-acceptance", version: "1" });
try {
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ["dist/index.js"], stderr: "ignore",
    env: { ...process.env, INFRACODEBASE_TOOLSETS: "core,ruleset_authoring", INFRACODEBASE_MCP_ANALYTICS: "0", INFRACODEBASE_OTEL_ENABLED: "0" },
  }));
  const tool = (name, args) => client.callTool({ name, arguments: args });
  const call = async (name, args) => {
    const result = await tool(name, args);
    assert(!result.isError, result.content?.[0]?.text);
    return result.structuredContent;
  };
  const input = { title: "Personal policy", request_id: "package-personal-create", tags:["Audit"], rules:[{title:"Location",content:"Use the approved region."}] };
  const personal = await call("create_personal_ruleset",input);
  assert.equal((await call("list_personal_rulesets",{tag:"audit"})).data[0].id, personal.id);
  const target = {ruleset_id:personal.id};
  const original = await call("get_personal_ruleset",target);
  const edited = await call("update_personal_ruleset",{...target,etag:original.etag,title:"Reviewed personal policy"});
  assert.deepEqual(await call("create_personal_ruleset",input),personal);
  assert.equal((await tool("delete_personal_ruleset",{...target,etag:original.etag})).structuredContent.code,"resource_changed");
  await call("delete_personal_ruleset",{...target,etag:edited.etag});
  const owner = {enterprise_id:process.env.TEST_EID};
  const enterprise = await call("create_enterprise_ruleset",{...owner,title:"Enterprise limits",tags:["audit"],request_id:"package-enterprise-create"});
  assert.equal((await call("list_enterprise_rulesets",{...owner,tag:"audit"})).data[0].id,enterprise.id);
  const read = await call("get_ruleset_details",{...owner,ruleset_id:enterprise.id});
  await call("delete_enterprise_ruleset",{...owner,ruleset_id:enterprise.id,etag:read.etag});
} finally {
  await client.close();
}
