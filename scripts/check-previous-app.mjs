import assert from "node:assert/strict";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";
const client=new Client({name:"previous-app-acceptance",version:"1"});
try{
 await client.connect(new StdioClientTransport({command:process.execPath,args:["dist/index.js"],env:{...process.env,INFRACODEBASE_TOOLSETS:"workspace_admin",INFRACODEBASE_MCP_ANALYTICS:"0",INFRACODEBASE_OTEL_ENABLED:"0"},stderr:"ignore"}));
 const {tools}=await client.listTools();assert(tools.some(t=>t.name==="list_workspaces"));assert(!tools.some(t=>t.name==="set_workspace_property_values"));
 const list=await client.callTool({name:"list_workspaces",arguments:{enterprise_id:process.env.TEST_EID}});
 assert(!list.isError,list.content[0]?.text);
 assert.deepEqual(JSON.parse(list.content[0].text).data.map(w=>w.id),[process.env.TEST_WID]);
 assert(!JSON.stringify(list).includes(process.env.TEST_HIDDEN));
}finally{await client.close();}
