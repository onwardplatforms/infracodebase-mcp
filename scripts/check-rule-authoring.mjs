import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";
const client=new Client({name:"rule-authoring-acceptance",version:"1"});
try {
  await client.connect(new StdioClientTransport({command:process.execPath,args:["dist/index.js"],
    env:{...process.env,INFRACODEBASE_TOOLSETS:"ruleset_authoring",INFRACODEBASE_MCP_ANALYTICS:"0",INFRACODEBASE_OTEL_ENABLED:"0"},stderr:"ignore"}));
  const call=async(name,args)=>{const response=await client.callTool({name,arguments:args});assert(!response.isError,response.content[0]?.text);return response.structuredContent;};
  const target={enterprise_id:process.env.TEST_EID,ruleset_id:process.env.TEST_RID};
  const initial=(await call("list_enterprise_rules",target)).data[0];
  const ref={...target,rule_id:initial.id};
  const proposed=await call("update_enterprise_rule",{...ref,etag:initial.etag,title:"Policy change awaiting review"});
  assert.equal(proposed.outcome,"submitted");assert(proposed.review_id);
  const read=await call("get_enterprise_rule",ref);assert.notEqual(read.title,"Policy change awaiting review");assert.notEqual(read.etag,initial.etag);
  const stale=await client.callTool({name:"update_enterprise_rule",arguments:{...ref,etag:initial.etag,title:"Outdated change"}});
  assert(stale.isError);
  const group={enterprise_id:target.enterprise_id,review_id:proposed.review_id};
  const page=await call("list_enterprise_ruleset_reviews",{enterprise_id:target.enterprise_id});
  assert(page.data.some(r=>r.id===group.review_id));
  const review=await call("get_enterprise_ruleset_review",group);
  assert.equal(review.changes[0].title,"Policy change awaiting review");
  const pending=await client.callTool({name:"decide_enterprise_ruleset_review",arguments:{...group,etag:review.etag,decision:"approve",reason:"Paired MCP acceptance"}});
  assert(pending.isError);assert.match(JSON.stringify(pending.content),/agent_proposal=/);
  const policy=await call("list_enterprise_rule_policies",ref);assert.equal(policy.rule_id,initial.id);
} finally {await client.close();}
