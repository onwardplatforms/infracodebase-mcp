import assert from "node:assert/strict";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";
for (const token of [process.env.TEST_VIEWER,process.env.INFRACODEBASE_TOKEN]) {
  const client=new Client({name:"workspace-remote-acceptance",version:"1"});
  try {
    await client.connect(new StdioClientTransport({command:process.execPath,args:["dist/index.js"],env:{...process.env,INFRACODEBASE_TOKEN:token,INFRACODEBASE_TOOLSETS:"workspace_admin",INFRACODEBASE_MCP_ANALYTICS:"0",INFRACODEBASE_OTEL_ENABLED:"0"}}));
    const call=(name,args={})=>client.callTool({name,arguments:{enterprise_id:process.env.TEST_EID,workspace_id:process.env.TEST_WID,...args}});
    const data=r=>{assert(!r.isError,r.content[0]?.text);return r.structuredContent??JSON.parse(r.content[0].text);};
    const review=data(await call("get_workspace_git_remote"));
    assert.equal(review.etag,process.env.TEST_ETAG);
    const pushed=await call("push_workspace_git_branch",{etag:review.etag,remote_sha:review.remote_sha});
    if(token===process.env.TEST_VIEWER){assert(pushed.isError);continue;}
    assert.equal(data(pushed).commit_sha,review.remote_sha);
    assert.equal(data(await call("pull_workspace_git_branch",{etag:review.etag})).changed,false);
    const pr=data(await call("open_workspace_pull_request",{etag:review.etag,title:"Review network",draft:true}));
    assert.equal(pr.number,31);
  }finally{await client.close();}
}
