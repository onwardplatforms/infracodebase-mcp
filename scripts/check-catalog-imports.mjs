import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
// Checks every operation through its own tool, not the grouped catalog.
process.env.INFRACODEBASE_CATALOG ??= "operations";

const env = process.env;
const client = new Client({ name: "catalog-import-acceptance", version: "1" });
try {
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ["dist/index.js"],
    env: { ...env, INFRACODEBASE_TOOLSETS: "integrations,workspace_admin",
      INFRACODEBASE_MCP_ANALYTICS: "0", INFRACODEBASE_OTEL_ENABLED: "0" },
    stderr: "ignore",
  }));
  for (const kind of ["module", "template"]) {
    const body = { connection_id: env.TEST_CONNECTION, path: "acme/" + kind };
    const tool = await client.callTool({ name: "import_workspace_" + kind,
      arguments: { enterprise_id: env.TEST_EID, ...body, request_id: kind } });
    assert(!tool.isError, tool.content?.[0]?.text);
    const imported = tool.structuredContent;
    assert.equal(imported.kind, kind.toUpperCase());
    const { stdout } = await promisify(execFile)("curl", [
      "--silent", "--show-error", "--fail-with-body", "--write-out", "\n%{http_code}",
      "--header", "Authorization: Bearer " + env.INFRACODEBASE_TOKEN,
      "--header", "Content-Type: application/json", "--header", "Idempotency-Key: " + kind,
      "--data", JSON.stringify(body), env.INFRACODEBASE_API_URL + "/enterprises/" + env.TEST_EID + "/" + kind + "s/import",
    ]);
    const cut = stdout.lastIndexOf("\n");
    assert.equal(stdout.slice(cut + 1), "201");
    assert.deepEqual(JSON.parse(stdout.slice(0, cut)), imported);
  }
} finally {
  await client.close();
}
