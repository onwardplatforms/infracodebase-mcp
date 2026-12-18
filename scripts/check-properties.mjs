import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";
const client=new Client({name:"property-acceptance",version:"1"});
try {
 await client.connect(new StdioClientTransport({command:process.execPath,args:["dist/index.js"],env:{...process.env,INFRACODEBASE_TOOLSETS:"workspace_admin",INFRACODEBASE_MCP_ANALYTICS:"0",INFRACODEBASE_OTEL_ENABLED:"0"},stderr:"ignore"}));
 const call=async(name,args)=>{const res=await client.callTool({name,arguments:args});assert(!res.isError,res.content[0]?.text);return res.structuredContent;};
 const root={enterprise_id:process.env.TEST_EID},ws={...root,workspace_id:process.env.TEST_WID};
 const manage=(operation,mode,previewToken)=>call("manage_enterprise_properties",{...root,operation,mode,...(previewToken&&{previewToken})});
 const op={action:"create",property:{type:"boolean",name:"regulated",editableBy:"workspace"}};
 const preview=await manage(op,"preview");
 assert(preview.workspaces.some(w=>w.id===ws.workspace_id));
 const {property}=await manage(op,"commit",preview.previewToken);
 assert((await call("list_enterprise_properties",root)).data.some(p=>p.id===property.id));
 const values=[{property:property.id,value:true}];
 const impact=await call("preview_workspace_property_values",{...ws,values});
 const after=await call("set_workspace_property_values",{...ws,values,previewToken:impact.previewToken});
 assert.equal(after.properties.find(p=>p.id===property.id).value,true);
 const usage=await call("get_enterprise_property_usage",{...root,property_id:property.id,kind:"workspaces"});
 assert(usage.data.some(w=>w.id===ws.workspace_id));
 const lifecycle={action:"delete",propertyId:property.id};
 const removal=await manage(lifecycle,"preview");assert(removal.workspaces.some(w=>w.id===ws.workspace_id));
 assert.equal((await manage(lifecycle,"commit",removal.previewToken)).deleted,true);
}finally{await client.close();}
