import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
import {randomUUID} from "node:crypto";
import assert from "node:assert/strict";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";
const client=new Client({name:"write-only-secret-acceptance",version:"1"});
try {
  await client.connect(new StdioClientTransport({command:process.execPath,args:["dist/index.js"],
    env:{...process.env,INFRACODEBASE_TOOLSETS:"integrations,workspace_admin",INFRACODEBASE_MCP_ANALYTICS:"0",INFRACODEBASE_OTEL_ENABLED:"0"},stderr:"ignore"}));
  const synthetic=randomUUID(),replacement=randomUUID();
  const call=async(name,args)=>{const response=await client.callTool({name,arguments:args});const all=JSON.stringify(response);
    assert(!all.includes(synthetic)&&!all.includes(replacement),"Response exposed a secret");assert(!response.isError,response.content[0]?.text);return response.structuredContent;};
  for (const scope of ["workspace","enterprise"]) {
    const target={enterprise_id:process.env.TEST_EID,...(scope==="workspace"&&{workspace_id:process.env.TEST_WID})};
    const args={...target,request_id:randomUUID(),key:"STDIO_ACCEPTANCE",value:synthetic};
    const row=await call("create_"+scope+"_secret",args);
    assert.deepEqual(await call("create_"+scope+"_secret",args),row);
    const id={...target,secret_id:row.id};
    assert.deepEqual(await call("get_"+scope+"_secret",id),row);
    const updated=await call("update_"+scope+"_secret",{...id,etag:row.etag,value:replacement});
    assert.notEqual(updated.etag,row.etag);
    assert((await call("delete_"+scope+"_secret",{...id,etag:updated.etag})).deleted);
  }
} finally {await client.close();}
