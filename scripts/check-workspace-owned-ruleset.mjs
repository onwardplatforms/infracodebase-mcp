import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";

const client = new Client({name:"workspace-ruleset-acceptance",version:"1"});
try {
  await client.connect(new StdioClientTransport({command:process.execPath,args:["dist/index.js"],env:{...process.env,INFRACODEBASE_TOOLSETS:"ruleset_authoring",INFRACODEBASE_MCP_ANALYTICS:"0",INFRACODEBASE_OTEL_ENABLED:"0"},stderr:"ignore"}));
  const owner={enterprise_id:process.env.TEST_EID,workspace_id:process.env.TEST_WID};
  const tool=(name,args)=>client.callTool({name,arguments:{...owner,...args}});
  const call=async(name,args)=>{const r=await tool(name,args);assert(!r.isError,r.content?.[0]?.text);return r.structuredContent;};
  const input={title:"Workspace guidance",tags:[" IaC "],request_id:"workspace-ruleset-create"};
  const row=await call("create_workspace_ruleset",input);
  assert.deepEqual(row.tags,["iac"]);
  assert.deepEqual(await call("create_workspace_ruleset",input),row);
  const target={ruleset_id:row.id};
  const original=await call("get_workspace_ruleset",target);
  const edited=await call("update_workspace_ruleset",{...target,etag:original.etag,title:"Reviewed workspace guidance",enabled:false});
  assert.equal(edited.enabled,false);
  assert.equal((await tool("delete_workspace_ruleset",{...target,etag:original.etag})).structuredContent.code,"resource_changed");
  await call("delete_workspace_ruleset",{...target,etag:edited.etag});
  assert.equal((await tool("get_workspace_ruleset",target)).structuredContent.code,"ruleset_not_found");
} finally { await client.close(); }
