import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";
const client=new Client({name:"workflow-recovery-acceptance",version:"1"});
try{
 await client.connect(new StdioClientTransport({command:process.execPath,args:["dist/index.js"],env:{...process.env,INFRACODEBASE_TOOLSETS:"workflows",INFRACODEBASE_MCP_ANALYTICS:"0",INFRACODEBASE_OTEL_ENABLED:"0"},stderr:"ignore"}));
 const ws={enterprise_id:process.env.TEST_EID,workspace_id:process.env.TEST_WID};
 const ref={run_id:process.env.TEST_RUN};
 const call=async(name,args)=>{const res=await client.callTool({name,arguments:{...ws,...args}});assert(!res.isError,res.content[0]?.text);return res.structuredContent??JSON.parse(res.content[0].text);};
 const list=await call("list_workflow_runs",{active:"true"});assert(list.data.some(r=>r.id===ref.run_id));
 assert.equal((await call("get_workflow_run",ref)).status,"needs_attention");
 const evidence=await call("get_workflow_evidence",ref);
 assert.equal(evidence.evidence_intact,true);assert(evidence.records.length>0);
 const proof=evidence.supporting.find(c=>c.name==="shell");assert(proof);
 const recorded=await call("get_workflow_evidence_call",{...ref,call_id:proof.id});
 assert.equal(recorded.output_digest,proof.output_digest);assert(recorded.output.includes("ready"));assert(!JSON.stringify(recorded).includes("ghp_abcdefghijklmnopqrstuvwxyz0123"));
 const resumed=await call("resume_workflow_run",{...ref,reason:"Provider available again"});assert.equal(resumed.status,"running");
 assert.equal((await call("cancel_workflow_run",{...ref,reason:"Acceptance complete"})).status,"cancelled");
 assert.equal((await call("get_workflow_run",{...ref,wait:2})).lifecycle,"cancelled");
}finally{await client.close();}
