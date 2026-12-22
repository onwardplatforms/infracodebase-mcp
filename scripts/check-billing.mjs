import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";

for (const token of [process.env.INFRACODEBASE_TOKEN,process.env.TEST_VIEWER]) {
  const client=new Client({name:"billing-acceptance",version:"1"});
  try {
    await client.connect(new StdioClientTransport({command:process.execPath,args:["dist/index.js"],env:{...process.env,INFRACODEBASE_TOKEN:token,INFRACODEBASE_TOOLSETS:"analytics",INFRACODEBASE_MCP_ANALYTICS:"0",INFRACODEBASE_OTEL_ENABLED:"0"},stderr:"ignore"}));
    const tool=(name,args={})=>client.callTool({name,arguments:{enterprise_id:process.env.TEST_EID,...args}});
    if(token===process.env.TEST_VIEWER){
      // A role that can't manage payment methods isn't offered the tool at all (spec 3.7);
      // the API still refuses the call, which the app test checks over HTTP.
      const listed=(await client.listTools()).tools.map((t)=>t.name);
      assert(!listed.includes("open_payment_method_settings"));
      continue;
    }
    const call=async(name,args)=>{const r=await tool(name,args);assert(!r.isError,r.content?.[0]?.text);return r.structuredContent;};
    assert.equal((await call("get_billing_plan")).tier,"PRO");
    let cursor;const ids=[];
    do {
      const page=await call("list_billing_invoices",{limit:1,...(cursor && {cursor})});
      assert.equal(page.data.length,1);assert(!JSON.stringify(page).includes("invoice.example.invalid"));
      ids.push(page.data[0].id);cursor=page.next_cursor;
    }while(cursor);
    assert.deepEqual(ids,["in_first","in_second","in_third"]);
    assert((await call("open_payment_method_settings")).action_url.endsWith("/portal?flow=payment_method"));
    assert((await call("open_billing_plan_change")).action_url.endsWith("/settings/billing/upgrade"));
    assert.equal((await call("get_adoption_summary")).access.members,2);
    assert.deepEqual((await call("get_adoption_connections")).connections,[]);
    const today=new Date().toISOString().slice(0,10);
    assert.equal((await call("get_daily_adoption",{from:today,to:today})).days.length,1);
    assert.deepEqual((await call("list_observed_users",{date:today})).users,[]);
    assert.equal((await call("get_enterprise_usage_analytics",{days:"7"})).trend.days.length,7);
  }finally{await client.close();}
}
