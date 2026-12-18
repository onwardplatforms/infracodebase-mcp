import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";
const client=new Client({name:"team-acceptance",version:"1"});
try {
 await client.connect(new StdioClientTransport({command:process.execPath,args:["dist/index.js"],env:{...process.env,INFRACODEBASE_TOOLSETS:"access",INFRACODEBASE_MCP_ANALYTICS:"0",INFRACODEBASE_OTEL_ENABLED:"0"},stderr:"ignore"}));
 const enterprise_id=process.env.TEST_EID;
 const tool=(name,args)=>client.callTool({name,arguments:{enterprise_id,...args}});
 const call=async(name,args)=>{const r=await tool(name,args);assert(!r.isError,r.content?.[0]?.text);return r.structuredContent;};

 const input={name:"Platform",request_id:"new-team-1"};
 const team=await call("create_enterprise_team",input);
 assert.deepEqual(await call("create_enterprise_team",input),team);
 assert((await call("list_enterprise_teams",{})).data.some(item=>item.id===team.id));
 const target={team_id:team.id};
 assert.equal((await call("get_enterprise_team",target)).etag,team.etag);
 const intent={...target,etag:team.etag,add_member_ids:[process.env.TEST_MEMBER],request_id:"team-access-1"};
 const added=await call("update_enterprise_team_access",intent);
 assert.equal(added.members_added,1);
 assert.deepEqual(await call("update_enterprise_team_access",intent),added);
 assert((await call("list_enterprise_team_members",target)).data.some(m=>m.id===process.env.TEST_MEMBER));
 assert.deepEqual((await call("list_enterprise_team_directory_groups",target)).data,[]);
 const removed=await call("update_enterprise_team_access",{...target,etag:added.etag,remove_member_ids:[process.env.TEST_MEMBER],request_id:"team-access-2"});
 assert.equal(removed.members_removed,1);
 const edited=await call("update_enterprise_team",{...target,etag:removed.etag,name:"Platform engineering"});
 assert.equal(edited.name,"Platform engineering");
 assert.equal((await tool("delete_enterprise_team",{...target,etag:team.etag})).structuredContent.code,"resource_changed");
 const workspace={...target,workspace_id:process.env.TEST_WID};
 const absent=await call("get_team_workspace_access",workspace);
 assert.equal(absent.role,null);
 const granted=await call("set_team_workspace_access",{...workspace,role:"VIEWER",etag:absent.etag});
 assert.equal(granted.role.name,"VIEWER");
 assert.equal((await call("list_team_workspace_access",target)).data[0].workspace_id,workspace.workspace_id);
 const review=await call("get_enterprise_team",target);
 const bulk=await call("update_all_team_workspace_roles",{...target,role:"EDITOR",etag:review.etag});
 assert.equal(bulk.updated,1);
 assert.equal((await tool("set_team_workspace_access",{...workspace,role:null,etag:granted.etag})).structuredContent.code,"resource_changed");
 const latest=await call("get_team_workspace_access",workspace);
 assert.equal(latest.role.name,"EDITOR");
 assert.equal((await call("set_team_workspace_access",{...workspace,role:null,etag:latest.etag})).role,null);
 await call("delete_enterprise_team",{...target,etag:(await call("get_enterprise_team",target)).etag});
 assert.equal((await tool("get_enterprise_team",target)).structuredContent.code,"team_not_found");
} finally{await client.close();}
