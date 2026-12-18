import assert from "node:assert/strict";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";

for (const [token, expected] of [[process.env.INFRACODEBASE_TOKEN,JSON.parse(process.env.TEST_SEARCH)], [process.env.TEST_READER,JSON.parse(process.env.TEST_VISIBLE)]]) {
  const client = new Client({name:"resource-search-check",version:"1"});
  try {
    await client.connect(new StdioClientTransport({command:process.execPath,args:["dist/index.js"],env:{...process.env,INFRACODEBASE_TOKEN:token,INFRACODEBASE_MCP_ANALYTICS:"0"},stderr:"ignore"}));
    const hits = {};
    let cursor;
    do {
      const result = await client.callTool({name:"search",arguments:{q:"Compass",enterprise_id:process.env.TEST_EID,limit:2,...(cursor&&{cursor})}});
      assert(!result.isError,result.content[0]?.text);
      for (const hit of result.structuredContent.data) {
        assert(!(hit.id in hits));
        assert(new URL(hit.web_url).pathname.startsWith("/"+process.env.TEST_SLUG+"/"));
        hits[hit.id]=hit.object;
      }
      cursor=result.structuredContent.next_cursor;
    } while (cursor);
    assert.deepEqual(hits,expected);
  } finally {await client.close();}
}
