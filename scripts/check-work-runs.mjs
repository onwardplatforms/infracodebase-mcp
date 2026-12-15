import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {randomUUID} from "node:crypto";
import assert from "node:assert/strict";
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
 const startArgs={slug:"account-vending",inputs:{environment:"production",owner:"Finance"},request_id:randomUUID()};
 const first=await call("start_workflow",startArgs);assert.equal(first.run.status,"queued");
 const repeated=await call("start_workflow",startArgs);assert.deepEqual(repeated.run,first.run);
} finally { await client.close(); }
