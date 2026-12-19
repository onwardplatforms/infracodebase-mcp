import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";
const client=new Client({name:"role-acceptance",version:"1"});
try {
 await client.connect(new StdioClientTransport({command:process.execPath,args:["dist/index.js"],env:{...process.env,INFRACODEBASE_TOOLSETS:"access",INFRACODEBASE_MCP_ANALYTICS:"0",INFRACODEBASE_OTEL_ENABLED:"0"},stderr:"ignore"}));
 const enterprise_id=process.env.TEST_EID;
 const tool=(name,args)=>client.callTool({name,arguments:{enterprise_id,...args}});
 const call=async(name,args)=>{const r=await tool(name,args);assert(!r.isError,r.content?.[0]?.text);return r.structuredContent;};


 const scope="enterprise";
 const fields={name:"Access reviewers",description:"Membership reviews",permissions:["enterprise.members.view"]};
 const input={scope,...fields,request_id:"custom-role-1"};
 const role=await call("create_custom_role",input);
 assert.equal(role.built_in,false);
 assert.deepEqual(await call("create_custom_role",input),role);
 const list=await call("list_roles",{scope,custom_only:"true"});
 assert(list.data.some(r=>r.id===role.id));
 const target={scope,role_id:role.id};
 assert.equal((await call("get_role_definition",target)).etag,role.etag);
 const changed=await call("update_custom_role",{...target,...fields,etag:role.etag,permissions:[...fields.permissions,"enterprise.members.invite"]});
 assert.deepEqual(changed.permissions,["enterprise.members.invite","enterprise.members.view"]);
 assert.equal((await tool("delete_custom_role",{...target,etag:role.etag})).structuredContent.code,"resource_changed");
 await call("delete_custom_role",{...target,etag:changed.etag});
 assert.equal((await tool("get_role_definition",target)).structuredContent.code,"role_not_found");
} finally{await client.close();}
