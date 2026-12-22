import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {randomUUID} from "node:crypto";
import assert from "node:assert/strict";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";
const client=new Client({name:"work-run-acceptance",version:"1"});
try {
 await client.connect(new StdioClientTransport({command:process.execPath,args:["dist/index.js"],env:{...process.env,INFRACODEBASE_TOOLSETS:"work,workflows",INFRACODEBASE_MCP_ANALYTICS:"0",INFRACODEBASE_OTEL_ENABLED:"0"},stderr:"ignore"}));
 const target={enterprise_id:process.env.TEST_EID,workspace_id:process.env.TEST_WID};
 const call=async(name,args)=>{const response=await client.callTool({name,arguments:{...target,...args}});assert(!response.isError,response.content[0]?.text);return response.structuredContent??JSON.parse(response.content[0].text);};
 const conversationArgs={title:"Review the deployment",client_id:randomUUID(),request_id:randomUUID()};
 const conversation=await call("create_work_conversation",conversationArgs);
 assert.deepEqual(await call("create_work_conversation",conversationArgs),conversation);
 const messageArgs={conversation_id:conversation.id,content:"Summarize the deployment.",client_id:randomUUID(),request_id:randomUUID()};
 const message=await call("send_work_message",messageArgs);assert.equal(message.run.status,"QUEUED");
 assert.deepEqual(await call("send_work_message",messageArgs),message);
 const ref={conversation_id:conversation.id},runRef={...ref,run_id:message.run.id};
 assert((await call("list_work_conversations",{})).data.some(r=>r.id===conversation.id));
 assert((await call("list_work_messages",ref)).data.some(r=>r.content===messageArgs.content));
 assert((await call("list_work_runs",ref)).data.some(r=>r.id===message.run.id));
 assert.equal((await call("get_work_run",runRef)).status,"QUEUED");
 const viewer=new Client({name:"conversation-viewer",version:"1"});
 try{
  await viewer.connect(new StdioClientTransport({command:process.execPath,args:["dist/index.js"],env:{...process.env,INFRACODEBASE_TOKEN:process.env.TEST_VIEWER_TOKEN,INFRACODEBASE_TOOLSETS:"work",INFRACODEBASE_MCP_ANALYTICS:"0",INFRACODEBASE_OTEL_ENABLED:"0"},stderr:"ignore"}));
  const readAs=(name,args)=>viewer.callTool({name,arguments:{...target,...args}});
  assert((await readAs("get_work_conversation",ref)).isError);
  const permissions=await call("get_work_conversation_sharing",ref);
  const granted=await call("share_work_conversation",{...ref,user_id:process.env.TEST_VIEWER,role:"VIEWER",expected_version:permissions.version});
  assert.equal((await readAs("get_work_conversation",ref)).structuredContent.my_role,"VIEWER");
  assert((await readAs("cancel_work_run",runRef)).isError);
  await call("share_work_conversation",{...ref,user_id:process.env.TEST_VIEWER,role:null,expected_version:granted.version});
  assert((await readAs("list_work_messages",ref)).isError);
 }finally{await viewer.close();}
 const stopped=await call("cancel_work_run",runRef);assert.equal(stopped.lifecycle,"cancelled");
 assert.equal((await call("get_work_run",{...runRef,wait:2})).status,"CANCELLED");
 const current=await call("get_work_conversation",ref);
 const archived=await call("set_work_conversation_archived",{...ref,archived:true,expected_version:current.version});
 assert(archived.archived_at);
 assert((await call("list_work_conversations",{archived:"true"})).data.some(r=>r.id===conversation.id));
 const startArgs={slug:"account-vending",inputs:{environment:"production",owner:"Finance"},request_id:randomUUID()};
 const first=await call("start_workflow",startArgs);assert.equal(first.run.status,"queued");
 const repeated=await call("start_workflow",startArgs);assert.deepEqual(repeated.run,first.run);
} finally { await client.close(); }
