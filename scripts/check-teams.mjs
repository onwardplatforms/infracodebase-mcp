import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
const client=new Client({name:"team-acceptance",version:"1"});
try {
 await client.connect(new StdioClientTransport({command:process.execPath,args:["dist/index.js"],env:{...process.env,INFRACODEBASE_TOOLSETS:"access",INFRACODEBASE_MCP_ANALYTICS:"0",INFRACODEBASE_OTEL_ENABLED:"0"},stderr:"ignore"}));
 const enterprise_id=process.env.TEST_EID;
 const tool=(name,args)=>client.callTool({name,arguments:{enterprise_id,...args}});
 const call=async(name,args)=>{const r=await tool(name,args);assert(!r.isError,r.content?.[0]?.text);return r.structuredContent;};

 const input={name:"Platform",request_id:"new-team-1"};
 const team=await call("create_enterprise_team",input);
 assert.deepEqual(await call("create_enterprise_team",input),team);
 assert((await call("list_enterprise_teams",{})).data.some(item=>item.id===team.id));
 const target={team_id:team.id};
 assert.equal((await call("get_enterprise_team",target)).etag,team.etag);
 const edited=await call("update_enterprise_team",{...target,etag:team.etag,name:"Platform engineering"});
 assert.equal(edited.name,"Platform engineering");
 assert.equal((await tool("delete_enterprise_team",{...target,etag:team.etag})).structuredContent.code,"resource_changed");
 await call("delete_enterprise_team",{...target,etag:edited.etag});
 assert.equal((await tool("get_enterprise_team",target)).structuredContent.code,"team_not_found");
} finally{await client.close();}
