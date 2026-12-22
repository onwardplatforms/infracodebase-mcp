import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";
const client = new Client({ name: "template-clone-acceptance", version: "1" });
try {
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["dist/index.js"],
      env: {
        ...process.env,
        INFRACODEBASE_TOOLSETS: "workspace_admin",
        INFRACODEBASE_MCP_ANALYTICS: "0",
        INFRACODEBASE_OTEL_ENABLED: "0",
      },
      stderr: "ignore",
    }),
  );
  const args = {
    enterprise_id: process.env.TEST_EID,
    template_workspace_id: process.env.TEST_TEMPLATE,
    name: "Packaged clone",
    request_id: randomUUID(),
  };
  const call = async (name, args) => {
    const r = await client.callTool({ name, arguments: args });
    assert(!r.isError, r.content[0]?.text);
    return r.structuredContent;
  };
  // create_workspace always links a repository: it refuses a create without one
  // before any request, and links the one it is given.
  const definition=(await client.listTools()).tools.find(tool=>tool.name==="create_workspace");
  assert(definition.inputSchema.required.includes("request_id"));
  for (const field of ["connection_id","repo_path","branch"]) assert(definition.inputSchema.required.includes(field), field);
  const unlinked=await client.callTool({name:"create_workspace",arguments:{enterprise_id:args.enterprise_id,name:"Packaged unlinked workspace",request_id:randomUUID()}});
  assert(unlinked.isError);
  assert.match(unlinked.content[0]?.text ?? "",/connection_id/);
  const direct = {enterprise_id:args.enterprise_id,name:"Packaged direct workspace",request_id:randomUUID(),
    connection_id:process.env.TEST_CONNECTION,repo_path:process.env.TEST_REPO_PATH,branch:process.env.TEST_BRANCH};
  const created=await call("create_workspace",direct);
  assert.equal(created.workspace.name,direct.name);
  assert.equal(created.repository_linked,true);
  assert.deepEqual(await call("create_workspace",direct),created);
  const mismatch=await client.callTool({name:"create_workspace",arguments:{...direct,name:"A different workspace"}});
  assert(mismatch.isError);
  assert.equal(mismatch.structuredContent.code,"idempotency_key_reused");
  const target={enterprise_id:args.enterprise_id,workspace_id:created.workspace.id};
  const meta=await call("get_workspace",target);
  const archived=await call("archive_workspace",{...target,etag:meta.etag});
  assert.equal(typeof archived.archived_at,"string");
  const listArchived=await call("list_workspaces",{enterprise_id:args.enterprise_id,archived:true});
  assert(listArchived.data.some(row=>row.id===target.workspace_id));
  const restored=await call("restore_workspace",{...target,etag:archived.etag});
  assert.equal(restored.archived_at,null);
  const saved = await call("create_workspace_from_template", args);
  assert.equal(saved.workspace.name, args.name);
  assert.deepEqual(await call("create_workspace_from_template", args), saved);
  assert.equal(
    (
      await call("get_workspace", {
        enterprise_id: args.enterprise_id,
        workspace_id: saved.workspace.id,
      })
    ).name,
    args.name,
  );
} finally {
  await client.close();
}
