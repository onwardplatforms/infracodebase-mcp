import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";

const env = process.env;
const client = new Client({name:"terraform-import-acceptance",version:"1"});
try {
  await client.connect(new StdioClientTransport({command:process.execPath,args:["dist/index.js"],
    env:{...env,INFRACODEBASE_TOOLSETS:"integrations",INFRACODEBASE_MCP_ANALYTICS:"0",INFRACODEBASE_OTEL_ENABLED:"0"},stderr:"ignore"}));
  const call=async(name,args={})=>{
    const result=await client.callTool({name,arguments:{enterprise_id:env.TEST_EID,connection_id:env.TEST_CONNECTION,source:env.TEST_SOURCE,...args}});
    assert(!result.isError,result.content[0]?.text);
    return result.structuredContent;
  };
  const reviewed=await call("review_terraform_module_import");
  assert.equal(reviewed.existing_workspace_id,null);
  const saved=await call("import_terraform_registry_module",{etag:reviewed.etag,request_id:"registry-acceptance"});
  const url=env.INFRACODEBASE_API_URL+"/enterprises/"+env.TEST_EID+"/integrations/terraform/"+env.TEST_CONNECTION+"/module-import";
  const {stdout}=await promisify(execFile)("curl",["-fsS","-H","Authorization: Bearer "+env.INFRACODEBASE_TOKEN,
    "-H","If-Match: "+reviewed.etag,"-H","Idempotency-Key: registry-acceptance","-H","Content-Type: application/json",
    "--data",JSON.stringify({source:env.TEST_SOURCE}),url]);
  assert.deepEqual(JSON.parse(stdout),saved);
  assert.equal((await call("review_terraform_module_import")).existing_workspace_id,saved.workspace_id);
} finally { await client.close(); }
