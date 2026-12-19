import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";
const client = new Client({name:"agent-tool-settings-acceptance",version:"1"});
try {
  await client.connect(new StdioClientTransport({command:process.execPath,args:["dist/index.js"],env:{...process.env,INFRACODEBASE_TOOLSETS:"integrations",INFRACODEBASE_MCP_ANALYTICS:"0",INFRACODEBASE_OTEL_ENABLED:"0"},stderr:"ignore"}));
  const invoke=(name,args)=>client.callTool({name,arguments:{enterprise_id:process.env.TEST_EID,...args}});
  const call=async(name,args)=>{const r=await invoke(name,args);assert(!r.isError,r.content?.[0]?.text);return r.structuredContent;};
  const settings=await call("get_agent_tool_settings",{});
  const policy={etag:settings.etag,deny_rules:["WebSearch"],ask_rules:["Read(**/README.md)"]};
  const changed=await call("update_agent_tool_settings",policy);
  assert.deepEqual(changed.allowed_built_in_tools,settings.allowed_built_in_tools);
  assert.deepEqual(changed.ask_rules,policy.ask_rules);
  assert.equal((await invoke("update_agent_tool_settings",{...policy,deny_rules:[]})).structuredContent.code,"resource_changed");
  assert.deepEqual(await call("get_agent_tool_settings",{}),changed);
  const policyRead=await call("get_enterprise_publication_policy",{});
  const parent=await call("set_enterprise_publication_policy",{etag:policyRead.etag,automatic:false,allow_workspace_override:true});
  assert.equal(parent.effective_automatic,false);
  const target={workspace_id:process.env.TEST_WID};
  const inherited=await call("get_workspace_publication_policy",target);
  assert.equal(inherited.automatic,null);
  const override=await call("set_workspace_publication_policy",{...target,etag:inherited.etag,automatic:true});
  assert.equal(override.effective_automatic,true);
  await call("set_enterprise_publication_policy",{etag:parent.etag,automatic:false,allow_workspace_override:false});
  assert.equal((await invoke("set_workspace_publication_policy",{...target,etag:override.etag,automatic:null})).structuredContent.code,"missing_permission");
} finally {await client.close();}
