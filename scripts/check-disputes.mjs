import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";

const client = new Client({name:"dispute-acceptance",version:"1"});
try {
  await client.connect(new StdioClientTransport({
    command:process.execPath,args:["dist/index.js"],
    env:{...process.env,INFRACODEBASE_TOOLSETS:"core,compliance_admin",INFRACODEBASE_MCP_ANALYTICS:"0",INFRACODEBASE_OTEL_ENABLED:"0"},stderr:"ignore"
  }));
  const target={enterprise_id:process.env.TEST_EID,workspace_id:process.env.TEST_WID};
  const args={...target,evaluation_id:process.env.TEST_EVAL};
  const call=(name,fields)=>client.callTool({name,arguments:{...args,...fields}});
  const key=crypto.randomUUID();
  const claim={rule_id:process.env.TEST_RULE_ID,corrected_status:"fail",note:"Verify audit identity in this run.",request_id:key};
  const first=await call("open_finding_dispute",claim);
  assert(!first.isError,first.content[0]?.text);
  const opened=first.structuredContent;
  assert.equal(opened.status,"open");
  assert.deepEqual((await call("open_finding_dispute",claim)).structuredContent,opened);
  const item={dispute_id:opened.id};
  const details=(await call("get_finding_dispute",item)).structuredContent;
  assert.equal(details.etag,opened.etag);
  const decision={...item,expected_etag:details.etag,note:"The original verdict matches our evidence."};
  assert((await call("approve_finding_dispute",decision)).isError);
  const rejected=await call("reject_finding_dispute",decision);
  assert(!rejected.isError,rejected.content[0]?.text);
  assert.equal(rejected.structuredContent.status,"rejected");
  assert.equal((await call("list_finding_disputes",{limit:1})).structuredContent.data[0].review_note,decision.note);
} finally { await client.close(); }
