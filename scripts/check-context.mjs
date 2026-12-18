import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";

const client=new Client({name:"context-acceptance",version:"1"});
const target={enterprise_id:process.env.TEST_EID,workspace_id:process.env.TEST_WID};
const call=(name,args)=>client.callTool({name,arguments:args});
async function resource(name,args){
  const res=await call(name,args);
  assert(!res.isError,res.content[0]?.text);
  return res.structuredContent;
}
try{
  await client.connect(new StdioClientTransport({command:process.execPath,args:["dist/index.js"],env:{...process.env,INFRACODEBASE_TOOLSETS:"core",INFRACODEBASE_MCP_ANALYTICS:"0",INFRACODEBASE_OTEL_ENABLED:"0"},stderr:"ignore"}));
  await resource("enable_toolsets",{toolsets:["workspace_admin"]});
  const input={...target,url:"https://example.com/architecture",title:"Architecture review",request_id:randomUUID()};
  const created=await resource("add_workspace_context_link",input);
  assert.equal((await resource("add_workspace_context_link",input)).id,created.id);
  const item={...target,item_id:created.id};
  const page=await resource("list_workspace_context_links",target);
  assert(page.data.some(row=>row.id===created.id));
  const read=await resource("get_workspace_context_link",item);
  const fresh=await resource("update_workspace_context_link",{...item,etag:read.etag,description:"Reviewed"});
  assert.equal(fresh.description,"Reviewed");
  const stale=await call("update_workspace_context_link",{...item,etag:read.etag,description:"Other change"});
  assert.equal(stale.structuredContent.code,"resource_changed");
  await resource("delete_workspace_context_link",item);
  assert((await call("get_workspace_context_link",item)).isError);
}finally{await client.close();}
