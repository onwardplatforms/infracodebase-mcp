import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";
for (const token of [process.env.INFRACODEBASE_TOKEN,process.env.TEST_VIEWER]){
 const client=new Client({name:"vcs-acceptance",version:"1"});
 try{
 await client.connect(new StdioClientTransport({command:process.execPath,args:["dist/index.js"],env:{...process.env,INFRACODEBASE_TOKEN:token,INFRACODEBASE_TOOLSETS:"integrations",INFRACODEBASE_MCP_ANALYTICS:"0",INFRACODEBASE_OTEL_ENABLED:"0"},stderr:"ignore"}));
 const tool=(name,args)=>client.callTool({name,arguments:{enterprise_id:process.env.TEST_EID,...args}});
 const handoff=await tool("connect_vcs_provider",{provider:"gitlab"});
 if(token===process.env.TEST_VIEWER){assert(handoff.isError);continue;}
 assert.equal(handoff.structuredContent.code,"user_action_required");
 assert(handoff.structuredContent.action_url.endsWith("/connect/gitlab"));
 for(const [name,args] of [["list_vcs_connections",{}],["list_vcs_repos",{connection_id:process.env.TEST_CONNECTION}]]){
 let cursor;const rows=[];
 do{
 const r=await tool(name,{...args,limit:1,...(cursor && {cursor})});
 assert(!r.isError,r.content?.[0]?.text);
 const page=r.structuredContent??JSON.parse(r.content[0].text);
 assert.equal(page.data.length,1);rows.push(page.data[0]);cursor=page.next_cursor;
 }while(cursor);
 assert.equal(new Set(rows.map(r=>r.id??r.path)).size,2);
 }
 }finally{await client.close();}
}
