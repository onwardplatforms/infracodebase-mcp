import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";
const client=new Client({name:"people-acceptance",version:"1"});
try {
 await client.connect(new StdioClientTransport({command:process.execPath,args:["dist/index.js"],env:{...process.env,INFRACODEBASE_TOOLSETS:"access",INFRACODEBASE_MCP_ANALYTICS:"0",INFRACODEBASE_OTEL_ENABLED:"0"},stderr:"ignore"}));
 const enterprise_id=process.env.TEST_EID,user_id=process.env.TEST_MEMBER;
 const tool=(name,args)=>client.callTool({name,arguments:{enterprise_id,...args}});
 const call=async(name,args)=>{const r=await tool(name,args);assert(!r.isError,r.content?.[0]?.text);return r.structuredContent;};
 const intent={email:"stdio-invite@example.invalid",request_id:"stdio-invite-1"};
 const invite=await call("invite_enterprise_member",intent);
 assert.equal(invite.delivery,"queued");assert.equal(invite.email,intent.email);assert(!("token" in invite));
 assert.deepEqual(await call("invite_enterprise_member",intent),invite);
 const target={invitation_id:invite.id};
 assert.equal((await call("get_enterprise_invitation",target)).etag,invite.etag);
 const replacement=await call("resend_enterprise_invitation",{...target,etag:invite.etag,request_id:"stdio-resend-1"});
 assert.notEqual(replacement.etag,invite.etag);
 assert((await tool("revoke_enterprise_invitation",{...target,etag:invite.etag})).isError);
 await call("revoke_enterprise_invitation",{...target,etag:replacement.etag});
 assert((await tool("get_enterprise_invitation",target)).isError);
 const members=await call("list_enterprise_members",{limit:1});
 assert.equal(members.data.length,1);assert(members.next_cursor);
 const next=await call("list_enterprise_members",{limit:1,cursor:members.next_cursor});
 assert.notEqual(next.data[0].id,members.data[0].id);
 const initial=await call("get_enterprise_member",{user_id});
 assert.equal(initial.role.name,"MEMBER");
 const updated=await call("change_enterprise_member_role",{user_id,role:"VIEWER",etag:initial.etag});
 assert.equal(updated.role.name,"VIEWER");
 const stale=await tool("remove_enterprise_member",{user_id,etag:initial.etag});
 assert(stale.isError);assert.equal(stale.structuredContent.code,"resource_changed");
 await call("remove_enterprise_member",{user_id,etag:updated.etag});
 const absent=await tool("get_enterprise_member",{user_id});assert(absent.isError);assert.equal(absent.structuredContent.code,"user_not_found");
} finally{await client.close();}
