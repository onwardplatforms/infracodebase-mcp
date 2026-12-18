import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";
const client=new Client({name:"personal-connections-acceptance",version:"1"});
try {
 await client.connect(new StdioClientTransport({command:process.execPath,args:["dist/index.js"],env:{...process.env,INFRACODEBASE_TOOLSETS:"integrations",INFRACODEBASE_MCP_ANALYTICS:"0",INFRACODEBASE_OTEL_ENABLED:"0"},stderr:"ignore"}));
 const tool=(name,args)=>client.callTool({name,arguments:args});
 const call=async(name,args)=>{const r=await tool(name,args);assert(!r.isError,r.content?.[0]?.text);return r.structuredContent;};
 const tenant={enterprise_id:process.env.TEST_EID};
 const rows=[];let cursor;
 do{
 const page=await call("list_personal_connections",{...tenant,limit:1,...(cursor && {cursor})});
 rows.push(...page.data);cursor=page.next_cursor;
 }while(cursor);
 assert.equal(rows.length,2);
 const row=rows.find(r=>r.id===process.env.TEST_GRANT);assert(row.etag);
 const handoff=await call("connect_personal_tool",{enterprise_id:process.env.TEST_OTHER,slug:row.slug});
 assert.equal(new URL(handoff.action_url).searchParams.get("enterprise_id"),process.env.TEST_OTHER);
 const result=await call("disconnect_personal_tool",{...tenant,grant_id:row.id,etag:row.etag});
 assert.equal(result.local_credential_removed,true);
}finally{await client.close();}
