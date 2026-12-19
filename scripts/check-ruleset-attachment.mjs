import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";

const client=new Client({name:"attachment-acceptance",version:"1"});
try {
  await client.connect(new StdioClientTransport({command:process.execPath,args:["dist/index.js"],env:{...process.env,INFRACODEBASE_TOOLSETS:"core,ruleset_authoring",INFRACODEBASE_MCP_ANALYTICS:"0",INFRACODEBASE_OTEL_ENABLED:"0"},stderr:"ignore"}));
  const owner={enterprise_id:process.env.TEST_EID,workspace_id:process.env.TEST_WID};
  const tool=(name,args)=>client.callTool({name,arguments:{...owner,...args}});
  const call=async(name,args)=>{const r=await tool(name,args);assert(!r.isError,r.content?.[0]?.text);return r.structuredContent;};
  const tags=await call("list_workspace_ruleset_tags",{limit:1});
  assert.deepEqual(tags.data,[{tag:"attachment",count:2}]);
  let cursor;const ids=[];
  do{
    const page=await call("list_workspace_rulesets",{tag:"attachment",limit:1,branch:"main",...(cursor && {cursor})});
    assert.equal(page.data.length,1);ids.push(page.data[0].id);cursor=page.next_cursor;
  }while(cursor);
  assert.equal(new Set(ids).size,3);
  const target={ruleset_id:process.env.TEST_RID};
  const before=await call("get_workspace_ruleset_attachment",target);
  assert.equal(before.enabled,null);assert.equal(before.effective_enabled,false);
  const on=await call("set_workspace_ruleset_attachment",{...target,etag:before.etag,enabled:true});
  assert.equal(on.effective_enabled,true);
  assert.equal((await tool("set_workspace_ruleset_attachment",{...target,etag:before.etag,enabled:false})).structuredContent.code,"resource_changed");
  const off=await call("set_workspace_ruleset_attachment",{...target,etag:on.etag,enabled:false});
  assert.equal(off.enabled,false);assert.equal(off.effective_enabled,false);
}finally{await client.close();}
