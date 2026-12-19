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
  const catalog=await call("list_connector_catalog",{limit:1});
  assert(catalog.data.length);
  const input={request_id:"connector-acceptance",connector_id:process.env.TEST_CONNECTOR,name:"Acceptance"};
  const connection=await call("add_connector_connection",input);
  assert.deepEqual(await call("add_connector_connection",input),connection);
  const target={connection_id:connection.id};
  assert.deepEqual(await call("get_connector_connection",target),connection);
  assert((await call("list_connector_connections",{})).data.some(c=>c.id===connection.id));
  const review=await call("get_connector_workflow_access",target);
  await call("set_connector_workflow_access",{...target,etag:review.etag,workflow_only:true,allowed_workflow_ids:[process.env.TEST_WORKFLOW]});
  const app=await call("get_connector_oauth_app",target);
  const saved=await call("save_connector_oauth_app",{...target,etag:app.etag,client_id:"test-id",client_secret:"test-private-value"});
  assert(saved.client_secret_set);assert(!JSON.stringify(saved).includes("test-private-value"));
  const stale=await invoke("remove_connector_oauth_app",{...target,etag:app.etag});
  assert.equal(stale.structuredContent.code,"resource_changed");
  assert.equal((await call("remove_connector_oauth_app",{...target,etag:saved.etag})).client_secret_set,false);
  process.stdout.write(connection.id);
} finally {await client.close();}
