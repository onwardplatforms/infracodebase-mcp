import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";

const env = process.env;
const client = new Client({ name: "module-inventory-acceptance", version: "1" });
try {
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ["dist/index.js"],
    env: { ...env, INFRACODEBASE_TOOLSETS:"workspace_admin",INFRACODEBASE_MCP_ANALYTICS:"0",INFRACODEBASE_OTEL_ENABLED:"0" },
    stderr:"ignore",
  }));
  const call = async (name, args) => {
    const result = await client.callTool({name, arguments:{enterprise_id:env.TEST_EID,...args}});
    assert(!result.isError, result.content[0]?.text);
    return result.structuredContent ?? JSON.parse(result.content[0].text);
  };
  const catalog=await call("list_modules",{limit:1});
  assert.equal(catalog.modules[0].id,env.TEST_MODULE);
  const first=await call("list_workspace_modules",{workspace_id:env.TEST_WID,limit:1});
  assert.equal(first.data.length,1);
  const url=env.INFRACODEBASE_API_URL+"/enterprises/"+env.TEST_EID+"/workspaces/"+env.TEST_WID+"/modules";
  const {stdout}=await promisify(execFile)("curl",["-fsS","-H","Authorization: Bearer "+env.INFRACODEBASE_TOKEN,
    url+"?limit=1&cursor="+encodeURIComponent(first.next_cursor)]);
  const last=JSON.parse(stdout);
  assert.deepEqual([first.data[0].name,last.data[0].name].sort(),["local","network"]);
  assert.equal(last.next_cursor,null);
  const consumers=await call("list_module_consumers",{module_id:env.TEST_MODULE});
  assert.equal(consumers.data[0].workspace.id,env.TEST_WID);
  assert.equal(consumers.data[0].scan.commit_sha,"a".repeat(40));
} finally { await client.close(); }
