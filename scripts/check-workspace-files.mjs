import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";
for (const token of [process.env.TEST_VIEWER, process.env.INFRACODEBASE_TOKEN]) {
  const client = new Client({ name: "workspace-files-acceptance", version: "1" });
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ["dist/index.js"],
        env: {
          ...process.env,
          INFRACODEBASE_TOKEN: token,
          INFRACODEBASE_TOOLSETS: "workspace_admin",
          INFRACODEBASE_MCP_ANALYTICS: "0",
          INFRACODEBASE_OTEL_ENABLED: "0",
        },
        stderr: "inherit",
      }),
    );
    const call = (name, args) =>
      client.callTool({
        name,
        arguments: {
          enterprise_id: process.env.TEST_EID,
          workspace_id: process.env.TEST_WID,
          ...args,
        },
      });
    const data = (r) => {
      assert(!r.isError, r.content[0]?.text);
      return r.structuredContent ?? JSON.parse(r.content[0].text);
    };
    const list = data(await call("list_workspace_files", {}));
    assert(list.data.some((e) => e.path === "main.tf"));
    const file = data(await call("get_workspace_file", { file_path: "main.tf" }));
    assert.equal(file.etag, process.env.TEST_ETAG);
    const args = { file_path: "main.tf", content: "updated through stdio\n", etag: file.etag };
    const saved = await call("write_workspace_file", args);
    if (token === process.env.TEST_VIEWER) {
      assert(saved.isError);
      continue;
    }
    const latest = data(saved);
    assert.notEqual(latest.etag, file.etag);
    const raw = "Visible <!--omit-->text<span hidden>private markup</span>\u202e.";
    const savedText = data(
      await call("write_workspace_file", { ...args, etag: latest.etag, content: raw }),
    );
    const read = await call("get_workspace_file", { file_path: "main.tf" });
    assert.equal(data(read).content, "Visible text.");
    assert(read._meta.warnings.length);
    assert(read.content[0].text.includes("Repository or user data"));
    assert(client.getInstructions().includes("workspace_admin:"));
    const long = "file content\n".repeat(9000);
    data(await call("write_workspace_file", { ...args, etag: savedText.etag, content: long }));
    const linked = await call("get_workspace_file", { file_path: "main.tf" });
    const link = linked.content.find((block) => block.type === "resource_link");
    assert(link, linked.content[0]?.text);
    assert.equal(new URL(link.uri).origin, new URL(process.env.INFRACODEBASE_API_URL).origin);
    assert.equal((await fetch(link.uri)).status, 401);
    const original = await fetch(link.uri, { headers: { Authorization: "Bearer " + token } });
    assert.equal(original.status, 200);
    const full = await original.json();
    assert.equal(full.content, long);
    data(await call("write_workspace_file", { ...args, etag: full.etag }));
    assert((await call("write_workspace_file", { ...args, content: "stale" })).isError);
  } finally {
    await client.close();
  }
}
