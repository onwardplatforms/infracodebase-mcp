import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";
const client = new Client({name:"model-settings-acceptance",version:"1"});
try {
  await client.connect(new StdioClientTransport({command:process.execPath,args:["dist/index.js"],env:{...process.env,INFRACODEBASE_TOOLSETS:"integrations",INFRACODEBASE_MCP_ANALYTICS:"0",INFRACODEBASE_OTEL_ENABLED:"0"},stderr:"ignore"}));
  const invoke=(name,args)=>client.callTool({name,arguments:{enterprise_id:process.env.TEST_EID,...args}});
  const call=async(name,args)=>{const r=await invoke(name,args);assert(!r.isError,r.content?.[0]?.text);return r.structuredContent;};
  const settings=await call("get_model_settings",{});
  const empty = await call("test_saved_model_connection", {etag:settings.etag});
  assert.deepEqual(empty.checks, [{model_id:"",kind:"chain",ok:false}]);
  assert.equal(empty.connected, false);
  const direct=await call("save_model_connection",{etag:settings.etag,provider:"ANTHROPIC",method:"DIRECT",api_key:"fixture-model-secret"});
  assert.equal(direct.direct_key_set,true);
  assert(!JSON.stringify(direct).includes("fixture-model-secret"));
  const stale=await invoke("set_model_spend_cap",{etag:settings.etag,monthly_spend_cap_usd:10});
  assert.equal(stale.structuredContent.code,"resource_changed");
  const cap=await call("set_model_spend_cap",{etag:direct.etag,monthly_spend_cap_usd:25});
  const trust=await call("set_bedrock_external_id",{etag:cap.etag,rotate:false});
  assert(trust.bedrock_config_set);
  const aws=await call("save_bedrock_model_connection",{etag:trust.etag,customer_role_arn:"arn:aws:iam::123456789012:role/model-access",region:"us-east-1",source_identity_template:null});
  const active=await call("activate_anthropic_model_connection",{etag:aws.etag,method:"DIRECT"});
  assert.deepEqual(await call("get_model_settings",{}),active);
} finally {await client.close();}
