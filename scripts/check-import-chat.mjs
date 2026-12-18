import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";

const env = process.env;
const client = new Client({name:"authoring-run-acceptance",version:"1"});
try {
  await client.connect(new StdioClientTransport({command:process.execPath,args:["dist/index.js"],
    env:{...env,INFRACODEBASE_TOOLSETS:"ruleset_authoring",INFRACODEBASE_MCP_ANALYTICS:"0",INFRACODEBASE_OTEL_ENABLED:"0"},stderr:"ignore"}));
  const call=async(name,args={})=>{
    const result=await client.callTool({name,arguments:{enterprise_id:env.TEST_EID,...args}});
    assert(!result.isError,result.content[0]?.text);
    return result.structuredContent;
  };
  const args={message:"Review the network standard.",files:[{name:"network.md",content:"Require TLS."}],request_id:"chat-turn"};
  const started=await call("start_enterprise_ruleset_import_chat",args);
  assert.equal(started.status,"queued");
  const url=env.INFRACODEBASE_API_URL+"/enterprises/"+env.TEST_EID+"/ruleset-imports/runs/"+started.id+"?wait=5";
  let run;
  for(let n=0;n<5;n++){
    const {stdout}=await promisify(execFile)("curl",["-fsS","-H","Authorization: Bearer "+env.INFRACODEBASE_TOKEN,url]);
    run=JSON.parse(stdout);if(run.status==="succeeded")break;
  }
  assert.equal(run.status,"succeeded");
  const history=await call("list_enterprise_ruleset_import_messages",{session_id:run.session_id});
  assert(history.data.some(row=>row.role==="assistant"&&row.text.includes("network rule")));
  assert.deepEqual(await call("start_enterprise_ruleset_import_chat",args),started);
} finally { await client.close(); }
