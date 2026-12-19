import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";

const env = process.env;
const client = new Client({name:"terraform-registry-acceptance",version:"1"});
try {
  await client.connect(new StdioClientTransport({command:process.execPath,args:["dist/index.js"],
    env:{...env,INFRACODEBASE_TOOLSETS:"integrations",INFRACODEBASE_MCP_ANALYTICS:"0",INFRACODEBASE_OTEL_ENABLED:"0"},stderr:"ignore"}));
  const call=async(name,args={})=>{
    const result=await client.callTool({name,arguments:{enterprise_id:env.TEST_EID,connection_id:env.TEST_CONNECTION,...args}});
    assert(!result.isError,result.content[0]?.text);
    return result.structuredContent;
  };
  const page=await call("list_terraform_organizations",{limit:1});
  assert.equal(page.data[0].name,"acme");
  const url=env.INFRACODEBASE_API_URL+"/enterprises/"+env.TEST_EID+"/integrations/terraform/"+env.TEST_CONNECTION+"/organizations";
  const {stdout}=await promisify(execFile)("curl",["-fsS","-H","Authorization: Bearer "+env.INFRACODEBASE_TOKEN,
    url+"?cursor="+encodeURIComponent(page.next_cursor)]);
  assert.equal(JSON.parse(stdout).data[0].name,"finance");
  const modules=await call("list_terraform_registry_modules");
  assert.equal(modules.data[0].source,"app.terraform.io/acme/network/aws");
  assert.deepEqual(modules.data[0].versions,["1.2.0"]);
} finally { await client.close(); }
