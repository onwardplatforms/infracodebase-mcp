import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";

const env = process.env;
const client = new Client({name:"draft-decision-acceptance",version:"1"});
try {
  await client.connect(new StdioClientTransport({command:process.execPath,args:["dist/index.js"],
    env:{...env,INFRACODEBASE_TOOLSETS:"ruleset_authoring",INFRACODEBASE_MCP_ANALYTICS:"0",INFRACODEBASE_OTEL_ENABLED:"0"},stderr:"ignore"}));
  const call=async(name,args={})=>{
    const result=await client.callTool({name,arguments:{enterprise_id:env.TEST_EID,session_id:env.TEST_SESSION,...args}});
    assert(!result.isError,result.content[0]?.text);
    return result.structuredContent;
  };
  const draft=await call("list_enterprise_import_drafts");
  assert.equal(draft.data[0].title,"Network controls");
  const saved=await call("discard_enterprise_import_drafts",{etag:draft.etag,request_id:"discard-reviewed"});
  assert.equal(saved.count,1);
  const url=env.INFRACODEBASE_API_URL+"/enterprises/"+env.TEST_EID+"/ruleset-imports/"+env.TEST_SESSION+"/drafts/discard";
  const {stdout}=await promisify(execFile)("curl",["-fsS","-X","POST","-H","Authorization: Bearer "+env.INFRACODEBASE_TOKEN,
    "-H","If-Match: "+draft.etag,"-H","Idempotency-Key: discard-reviewed",url]);
  assert.deepEqual(JSON.parse(stdout),saved);
  assert.deepEqual((await call("list_enterprise_import_drafts")).data,[]);
} finally { await client.close(); }
