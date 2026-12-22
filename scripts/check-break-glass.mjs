import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";

const client = new Client({name:"break-glass-acceptance",version:"1"});
try {
  await client.connect(new StdioClientTransport({
    command:process.execPath,args:["dist/index.js"],
    env:{...process.env,INFRACODEBASE_TOOLSETS:"core,compliance_admin",INFRACODEBASE_MCP_ANALYTICS:"0",INFRACODEBASE_OTEL_ENABLED:"0"},stderr:"ignore"
  }));
  const target={enterprise_id:process.env.TEST_EID,workspace_id:process.env.TEST_WID};
  const item={...target,review_id:process.env.TEST_REVIEW};
  const list=await client.callTool({name:"list_break_glass_reviews",arguments:target});
  assert(!list.isError,list.content[0]?.text);
  assert(list.structuredContent.data.some(r=>r.id===item.review_id&&r.status==="open"));
  const attempt=await client.callTool({name:"review_break_glass",arguments:{...item,disposition:"justified",note:"Verify the outage timeline"}});
  assert(attempt.isError,JSON.stringify(attempt));
  assert.match(JSON.stringify(attempt),/approval_requires_person/);
  const review=await client.callTool({name:"get_break_glass_review",arguments:item});
  assert.equal(review.structuredContent.status,"open");
} finally { await client.close(); }
