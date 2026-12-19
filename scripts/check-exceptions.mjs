import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";

const client=new Client({name:"exception-acceptance",version:"1"});
try {
  await client.connect(new StdioClientTransport({command:process.execPath,args:["dist/index.js"],env:{...process.env,INFRACODEBASE_TOOLSETS:"core",INFRACODEBASE_MCP_ANALYTICS:"0",INFRACODEBASE_OTEL_ENABLED:"0"},stderr:"ignore"}));
  const target={enterprise_id:process.env.TEST_EID,workspace_id:process.env.TEST_WID};
  const key=randomUUID();
  const args={...target,request_id:key,exceptions:[{rule_id:process.env.TEST_RULE_ID,type:"risk_acceptance",justification:"Recorded product decision"}]};
  const submit=()=>client.callTool({name:"submit_compliance_exceptions",arguments:args});
  const first=await submit();
  assert(!first.isError,first.content[0]?.text);
  assert.equal(first._meta.request_id,key);
  assert.equal(first.structuredContent.requested.length,1,JSON.stringify(first.structuredContent));
  assert.deepEqual((await submit()).structuredContent,first.structuredContent);
  const listed=await client.callTool({name:"list_compliance_exceptions",arguments:{...target,limit:1}});
  assert(!listed.isError,listed.content[0]?.text);
  assert.equal(listed.structuredContent.exceptions[0].rule_id,process.env.TEST_RULE_ID);
  assert.equal(listed.structuredContent.next_cursor,null);
} finally { await client.close(); }
