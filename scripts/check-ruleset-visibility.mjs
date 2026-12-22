import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";

const client=new Client({name:"ruleset-visibility-acceptance",version:"1"});
try {
  await client.connect(new StdioClientTransport({command:process.execPath,args:["dist/index.js"],
    env:{...process.env,INFRACODEBASE_TOOLSETS:"ruleset_authoring",INFRACODEBASE_MCP_ANALYTICS:"0",INFRACODEBASE_OTEL_ENABLED:"0"},stderr:"ignore"}));
  const args={enterprise_id:process.env.TEST_EID,ruleset_id:process.env.TEST_RID,condition:null};
  const preview=await client.callTool({name:"preview_ruleset_visibility",arguments:args});
  assert(!preview.isError,preview.content[0]?.text);
  const {preview_token,total_workspaces}=preview.structuredContent;
  assert(total_workspaces>0);
  const save=(token)=>client.callTool({name:"set_ruleset_visibility",arguments:{...args,preview_token:token}});
  const rejected=await save("old-preview");
  assert(rejected.isError);
  const saved=await save(preview_token);
  assert(!saved.isError,saved.content[0]?.text);
  assert.equal(saved.structuredContent.condition,null);
} finally {
  await client.close();
}
