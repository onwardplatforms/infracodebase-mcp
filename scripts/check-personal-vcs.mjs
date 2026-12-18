import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";
const client=new Client({name:"personal-vcs-acceptance",version:"1"});
try {
 await client.connect(new StdioClientTransport({command:process.execPath,args:["dist/index.js"],env:{...process.env,INFRACODEBASE_TOOLSETS:"integrations",INFRACODEBASE_MCP_ANALYTICS:"0",INFRACODEBASE_OTEL_ENABLED:"0"},stderr:"ignore"}));
 const call=async(name,args)=>{const r=await client.callTool({name,arguments:{enterprise_id:process.env.TEST_EID,...args}});assert(!r.isError,r.content?.[0]?.text);return r.structuredContent;};
 const rows=[];let cursor;
 do{const p=await call("list_personal_vcs_accounts",{limit:1,...(cursor&&{cursor})});rows.push(...p.data);cursor=p.next_cursor;}while(cursor);
 assert.equal(rows.length,2);
 for(const row of rows){
 const link=await call("connect_personal_vcs_account",{account_id:row.id});
 assert.equal(link.code,"user_action_required");const url=new URL(link.action_url);
 if(row.id==="github")assert.equal(url.pathname,"/api/github/oauth/authorize");
 else {assert.equal(url.searchParams.get("connection_id"),row.id);const r=await call("disconnect_personal_vcs_account",{account_id:row.id,etag:row.etag});assert.equal(r.provider_revocation_confirmed,false);}
 }
 const after=await call("list_personal_vcs_accounts",{});
 assert.equal(after.data.find(r=>r.id===process.env.TEST_CONNECTION).state,"none");
}finally{await client.close();}
