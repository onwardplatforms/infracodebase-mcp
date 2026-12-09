#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const toolName = "get_workspace_context";
class ProbeFailure extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

function classify(error) {
  if (error instanceof ProbeFailure) return error.reason;
  if (error?.code === -32001 || error?.name === "TimeoutError") return "timeout";
  if (error?.code === -32000 || error?.code === "ENOENT") return "connection_closed";
  return "request_failed";
}

export async function probeMcp({ apiUrl, token, workspaceId, command, args }) {
  const start = performance.now();
  const client = new Client({ name: "infracodebase-health-probe", version: "1" });
  const transport = new StdioClientTransport({
    command,
    args,
    env: {
      INFRACODEBASE_API_URL: apiUrl,
      INFRACODEBASE_TOKEN: token,
      INFRACODEBASE_MCP_ANALYTICS: "0",
      INFRACODEBASE_OTEL_ENABLED: "0",
    },
    stderr: "ignore",
  });
  let stage = "initialize";
  let reason;
  try {
    await client.connect(transport, { timeout: 25_000 });
    if (client.getServerVersion()?.name !== "infracodebase") {
      throw new ProbeFailure("invalid_reply");
    }

    stage = "tools/list";
    const discovery = await client.listTools({}, { timeout: 10_000 });
    if (!discovery.tools.some(({ name }) => name === toolName)) {
      throw new ProbeFailure("invalid_reply");
    }

    stage = "tools/call";
    const result = await client.callTool(
      { name: toolName, arguments: { workspace_id: workspaceId } },
      undefined,
      { timeout: 15_000 }
    );
    if (result.isError) throw new ProbeFailure("tool_error");
    const content = result.content.find((item) => item.type === "text");
    let payload;
    try {
      payload = JSON.parse(content?.text ?? "");
    } catch {
      throw new ProbeFailure("invalid_reply");
    }
    if (payload?.status !== "linked" || payload.workspace?.id !== workspaceId) {
      throw new ProbeFailure("invalid_reply");
    }
  } catch (error) {
    reason = classify(error);
  }
  const elapsed = Math.round(performance.now() - start);
  await client.close().catch(() => {});
  return { outcome: reason ? "failed" : "passed", stage, duration_ms: elapsed, ...(reason && { reason }) };
}

export async function reportProbe({ apiUrl, token, result }) {
  const response = await fetch(`${apiUrl.replace(/\/$/, "")}/mcp/analytics/probe`, {
    method: "POST",
    body: JSON.stringify(result),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(5_000),
  });
  await response.body?.cancel();
  return response.status;
}

async function main() {
  const { MCP_PROBE_API_URL: apiUrl, MCP_PROBE_TOKEN: token, MCP_PROBE_WORKSPACE_ID: workspaceId } = process.env;
  const version = process.env.MCP_PROBE_PACKAGE_VERSION || "latest";
  if (!apiUrl || !token || !workspaceId || !/^(?:latest|\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?)$/i.test(version)) {
    console.error("Set the probe API URL, enterprise token, workspace ID, and a valid package version.");
    process.exitCode = 1;
    return;
  }
  const url = URL.canParse(apiUrl) ? new URL(apiUrl) : null;
  if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    console.error("Use the deployment's HTTPS API base URL.");
    process.exitCode = 1;
    return;
  }

  const result = await probeMcp({
    apiUrl, token, workspaceId, command: "npx", args: ["-y", `@infracodebase/mcp@${version}`],
  });
  console.log(JSON.stringify(result));
  try {
    const status = await reportProbe({ apiUrl, token, result });
    if (status !== 204) {
      console.error(`MCP probe report was rejected (HTTP ${status}).`);
      process.exitCode = 1;
    }
  } catch {
    console.error("MCP probe report could not reach the tenant API.");
    process.exitCode = 1;
  }
  if (result.outcome === "failed") process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
