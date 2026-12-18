import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {randomUUID} from "node:crypto";
import assert from "node:assert/strict";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";
const client=new Client({name:"workflow-authoring-acceptance",version:"1"});
try {
 await client.connect(new StdioClientTransport({command:process.execPath,args:["dist/index.js"],env:{...process.env,INFRACODEBASE_TOOLSETS:"work,workflows",INFRACODEBASE_MCP_ANALYTICS:"0",INFRACODEBASE_OTEL_ENABLED:"0"},stderr:"ignore"}));
 const target={enterprise_id:process.env.TEST_EID,workspace_id:process.env.TEST_WID};
 const key=randomUUID();
 const input={enterprise_id:target.enterprise_id,name:"Verified authoring",slug:"stdio-authoring",request_id:key};
 const callTool=async(name,args)=>{const r=await client.callTool({name,arguments:args});assert(!r.isError,r.content[0]?.text);return r.structuredContent;};
 const w=await callTool("create_workflow_definition",input);assert.deepEqual(await callTool("create_workflow_definition",input),w);
 const ref={enterprise_id:target.enterprise_id,workflow_id:w.id};
 const bySlug=await callTool("get_workflow_definition",{enterprise_id:target.enterprise_id,workflow_slug:input.slug}); assert.equal(bySlug.id,w.id);
 const graph=JSON.parse(process.env.TEST_GRAPH);
 const v=await callTool("save_workflow_version",{...ref,etag:w.etag,request_id:randomUUID(),graph});
 assert.equal(v.version,1);const version={...ref,version_id:v.id};
 const p=await callTool("publish_workflow_version",version);assert(p.published);
 const work={...ref,workspace_id:target.workspace_id};
 const original=await callTool("get_workspace_workflow_attachment",work);
 const catalog=async()=>{
   let cursor;
   do {
     const page=await callTool("list_workspace_workflow_attachments",{...target,limit:10,...(cursor && {cursor})});
     const row=page.data.find(entry=>entry.id===w.id);
     if(row)return row;
     cursor=page.next_cursor;
   }while(cursor);
   throw Error("The authored workflow is missing from its workspace catalog");
 };
 const available=await catalog();
 assert.equal(available.etag,original.etag);
 assert.equal(available.workspace_enabled,false);
 assert.equal(available.published_version.id,v.id);
 const attached=await callTool("set_workspace_workflow_attachment",{...work,etag:original.etag,version_id:v.id,enabled:true});
 assert.equal(attached.version_id,v.id);
 const pinned=await catalog();assert.equal(pinned.pinned_version.id,v.id);assert.equal(pinned.etag,attached.etag);
 const updated=await callTool("get_workflow_definition",ref);
 const stale=await client.callTool({name:"edit_workflow_definition",arguments:{...ref,etag:w.etag,name:"Old version"}});
 assert(stale.isError);assert.notEqual(updated.etag,w.etag);
} finally { await client.close(); }
