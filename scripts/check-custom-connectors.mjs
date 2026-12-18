import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";
const client = new Client({name:"connector-acceptance",version:"1"});
try {
  await client.connect(new StdioClientTransport({command:process.execPath,args:["dist/index.js"],env:{...process.env,INFRACODEBASE_TOOLSETS:"integrations",INFRACODEBASE_MCP_ANALYTICS:"0",INFRACODEBASE_OTEL_ENABLED:"0"},stderr:"ignore"}));
  const invoke=(name,args)=>client.callTool({name,arguments:{enterprise_id:process.env.TEST_EID,...args}});
  const call=async(name,args)=>{const r=await invoke(name,args);assert(!r.isError,r.content?.[0]?.text);return r.structuredContent;};
  const install={name:"Release",config:{type:"http",url:"https://connector.example.invalid/private-route",headers:{"X-Release-Key":"{{API_KEY}}"}},credential_fields:[{key:"API_KEY",label:"Release key"}],request_id:"custom-acceptance"};
  const discovery=await call("discover_custom_connector_tools",{config:install.config});
  assert(discovery.connected);assert.equal(discovery.tools[0].name,"release_state");
  const custom=await call("create_custom_connector",install);
  assert.deepEqual(await call("create_custom_connector",install),custom);
  const template={connector_id:custom.id},target={connection_id:custom.connection_id};
  const found=await call("get_custom_connector",template);
  const edited=await call("update_custom_connector",{...template,etag:found.etag,description:"Release verification"});
  assert.equal(edited.credential_fields.length,1);
  const policy=await call("get_connector_settings",target);
  await call("update_connector_settings",{...target,etag:policy.etag,name:"Release verification",required:true});
  const original=await call("get_connector_connection",target);
  const saved=await call("configure_connector_connection",{...target,etag:original.etag,credentials:{API_KEY:"fixture-release-secret"}});
  assert(saved.enabled);assert(!JSON.stringify(saved).includes("fixture-release-secret"));
  const refreshed=await call("refresh_connector_status",{...target,etag:saved.etag});
  assert(refreshed.enabled);
  const off=await call("disable_connector_connection",{...target,etag:refreshed.etag});
  assert.equal(off.status,"disabled");
  await call("remove_connector_connection",{...target,etag:off.etag});
  process.stdout.write(target.connection_id);
} finally {await client.close();}
