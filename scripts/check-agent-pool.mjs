import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";
const client=new Client({name:"pool-acceptance",version:"1"});
try {
  await client.connect(new StdioClientTransport({command:process.execPath,args:["dist/index.js"],
    env:{...process.env,INFRACODEBASE_TOOLSETS:"analytics",INFRACODEBASE_MCP_ANALYTICS:"0",INFRACODEBASE_OTEL_ENABLED:"0"},stderr:"ignore"}));
  const read=async(name,args)=>{const response=await client.callTool({name,arguments:args});assert(!response.isError,response.content[0]?.text);return response.structuredContent;};
  const target={enterprise_id:process.env.TEST_EID};
  const status=await read("get_agent_pool",target);
  assert(status.agents.some(row=>row.id===process.env.TEST_EXECUTION&&row.status==="queued"));
  const history=await read("list_agent_executions",{...target,limit:1});
  assert.equal(history.data[0].id,process.env.TEST_EXECUTION);
} finally {await client.close();}
