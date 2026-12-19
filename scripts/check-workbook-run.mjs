import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";

const env = process.env;
const client = new Client({name:"workbook-run-acceptance",version:"1"});
try {
  await client.connect(new StdioClientTransport({command:process.execPath,args:["dist/index.js"],
    env:{...env,INFRACODEBASE_TOOLSETS:"ruleset_authoring",INFRACODEBASE_MCP_ANALYTICS:"0",INFRACODEBASE_OTEL_ENABLED:"0"},stderr:"ignore"}));
  const call=async(name,args={})=>{
    const result=await client.callTool({name,arguments:{enterprise_id:env.TEST_EID,...args}});
    assert(!result.isError,result.content[0]?.text);
    return result.structuredContent;
  };
  const file=env.TEST_WORKBOOK;
  const preview=await call("preview_enterprise_ruleset_workbook",{file});
  assert.equal(preview.changes.length,2);
  const started=await call("start_enterprise_ruleset_workbook",{file,token:preview.token,request_id:"xlsx-acceptance"});
  assert.equal(started.status,"queued");
  const url=env.INFRACODEBASE_API_URL+"/enterprises/"+env.TEST_EID+"/ruleset-imports/runs/"+started.id+"?wait=5";
  let run;
  for(let n=0;n<5;n++){
    const {stdout}=await promisify(execFile)("curl",["-fsS","-H","Authorization: Bearer "+env.INFRACODEBASE_TOKEN,url]);
    run=JSON.parse(stdout);if(run.status==="succeeded")break;
  }
  assert.equal(run.status,"succeeded");
  const drafts=await call("list_enterprise_import_drafts",{session_id:run.session_id});
  assert(drafts.data.some(row=>row.content==="Services must use TLS."));
  const replay=await call("start_enterprise_ruleset_workbook",{file,token:preview.token,request_id:"xlsx-acceptance"});
  assert.deepEqual(replay,started);
} finally { await client.close(); }
