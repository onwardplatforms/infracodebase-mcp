import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
import {randomUUID} from "node:crypto";
import assert from "node:assert/strict";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";
const client=new Client({name:"sandbox-policy-acceptance",version:"1"});
try {
  await client.connect(new StdioClientTransport({command:process.execPath,args:["dist/index.js"],
    env:{...process.env,INFRACODEBASE_TOOLSETS:"integrations",INFRACODEBASE_MCP_ANALYTICS:"0",INFRACODEBASE_OTEL_ENABLED:"0"},stderr:"ignore"}));
  const call=async(name,args)=>{const response=await client.callTool({name,arguments:args});assert(!response.isError,response.content[0]?.text);return response.structuredContent;};
  const target={enterprise_id:process.env.TEST_EID},args={...target,request_id:randomUUID(),host:"*.packages.example.com",purpose:"Read packages"};
  const row=await call("create_sandbox_network_rule",args);assert.deepEqual(await call("create_sandbox_network_rule",args),row);
  assert((await call("list_sandbox_network_rules",target)).data.some(r=>r.id===row.id));
  const ref={...target,rule_id:row.id};
  const updated=await call("update_sandbox_network_rule",{...ref,etag:row.etag,host:args.host,path:"/modules",allow_changes:false});
  assert.equal(updated.path,"/modules");assert.notEqual(updated.etag,row.etag);
  assert((await call("delete_sandbox_network_rule",{...ref,etag:updated.etag})).deleted);
} finally {await client.close();}
