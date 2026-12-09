#!/usr/bin/env node
import { probeMcp, reportProbe } from "./probe.mjs";
/** Exercises the built MCP server over stdio using a loopback REST API and OTLP collector. */

import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { TOOLS } from "../dist/tools/index.js";
import {
  attributes, connectionId, enterpriseId, existingRepo, exportedSpans, fixtureConfig,
  fixtureToken, newRepo, ruleset, startFixture, workspaceId,
} from "./mcp-fixture.mjs";

const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const options = { timeout: 5000 };
const fixture = await startFixture();
let diagnostics = "";

async function withClient(enabled, run, fleetEnabled = true) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    env: {
      ...fixtureConfig(fixture), INFRACODEBASE_OTEL_ENABLED: enabled ? "1" : "0", OTEL_LOG_LEVEL: "DEBUG",
      INFRACODEBASE_MCP_ANALYTICS: fleetEnabled ? "1" : "0",
    },
    stderr: "pipe",
  });
  transport.stderr.on("data", (chunk) => { diagnostics += chunk; });
  const client = new Client({ name: "smoke", version: "1" });
  const protocolErrors = [];
  client.onerror = (error) => { protocolErrors.push(error.message); };
  try {
    await client.connect(transport, options);
    assert.equal(client.getServerVersion().name, "infracodebase");
    const { tools } = await client.listTools({}, options);
    assert.deepEqual(new Set(tools.map((tool) => tool.name)), new Set(TOOLS.map((tool) => tool.name)));
    await run(client);
  } finally {
    await client.close();
  }
  assert.deepEqual(protocolErrors, [], "Stdout must contain only MCP protocol messages");
}

function payload(result) {
  assert.equal(result.isError, undefined, JSON.stringify(result));
  return JSON.parse(result.content[0].text);
}

function call(client, name, args, _meta) {
  return client.callTool({ name, arguments: args, _meta }, undefined, options);
}

try {
  await withClient(false, async (client) => {
    const context = payload(await call(client, "get_workspace_context", { repo_url: existingRepo }));
    assert.deepEqual(context.rulesets, [ruleset]);
  });
  assert.equal(fixture.exports.length, 0, "OTLP export must be off by default");
  assert.equal(fixture.fleetBatches.length, 0, "A deployment can disable analytics");
  fixture.fleetEnabled = true;
  await withClient(false, async (client) => {
    payload(await call(client, "get_workspace_context", { repo_url: existingRepo }));
  }, false);
  assert.equal(fixture.fleetBatches.length, 0, "The local opt-out overrides an enabled deployment");
  await withClient(false, async (client) => {
    assert.equal((await call(client, "get_workspace_context", { workspace_id: "unauthorized" })).isError, true);
  });
  const [batch] = fixture.fleetBatches;
  assert.deepEqual(batch.events.map(({ method }) => method), ["initialize", "tools/list", "tools/call"]);
  assert.equal(batch.events[2].failure, "authentication", "Fleet failure categories work without an OTLP exporter");
  fixture.fleetBatches.length = 0;

  await withClient(true, async (client) => {
    const context = payload(await call(client, "get_workspace_context", { repo_url: existingRepo }, {
      traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    }));
    assert.equal(context.status, "linked");
    assert.deepEqual(context.rulesets, [ruleset]);
    const failures = await Promise.all([
      call(client, "get_workspace_context", { workspace_id: 123 }),
      call(client, "unknown-private-fixture", {}),
      call(client, "get_workspace_context", { workspace_id: "unauthorized" }),
      call(client, "get_workspace_context", { workspace_id: "slow" }),
    ]);
    for (const failure of failures) assert.equal(failure.isError, true);

    const plan = payload(await call(client, "plan_workspace_setup", { repo_url: newRepo }));
    assert.equal(plan.status, "ready");
    assert.equal(fixture.workspace, undefined, "Planning must leave the fixture untouched");
    const setup = payload(await call(client, "setup_workspace", {
      enterprise_id: plan.enterprise.id,
      connection_id: plan.connection.id,
      repo_path: plan.repo.path,
      branch: plan.proposed.branch,
      workspace_name: plan.proposed.workspace_name,
      ruleset_ids: plan.proposed.ruleset_ids,
    }));
    assert.equal(setup.status, "linked");
    assert.equal(setup.workspace_id, workspaceId);
    assert.deepEqual(setup.context.rulesets, [ruleset]);
    assert.deepEqual(fixture.workspace, {
      name: "new-repo",
      ruleset_ids: [ruleset.id],
      repository: { connection_id: connectionId, path: "fixture/new-repo", branch: "main" },
    });
  });

  assert.equal(fixture.fleetBatches.flatMap(({ events }) => events).length, 9);
  const setupEvent = fixture.fleetBatches.flatMap(({ events }) => events).find(({ tool }) => tool === "setup_workspace");
  assert.equal(setupEvent.enterprise_id, enterpriseId, "The API can verify the operation's organization hint");
  const fleetContent = JSON.stringify(fixture.fleetBatches);
  for (const value of [fixtureToken, existingRepo, newRepo, connectionId, workspaceId, ruleset.name, "private API error"]) {
    assert.ok(!fleetContent.includes(value), `Fleet event contains fixture content: ${value}`);
  }
  const exported = JSON.stringify(fixture.exports);
  for (const privateValue of [fixtureToken, existingRepo, newRepo, enterpriseId, connectionId,
    workspaceId, ruleset.id, ruleset.name, "private API error", "private gateway timeout", "unknown-private-fixture"]) {
    assert.ok(!exported.includes(privateValue), `Export contains fixture data: ${privateValue}`);
  }

  const spans = exportedSpans(fixture);
  const calls = spans.filter((span) => attributes(span.attributes)["mcp.method.name"] === "tools/call");
  assert.equal(calls.length, 7, "One span per attempted tool call");
  assert.ok(calls.every((span) => attributes(span.attributes)["mcp.protocol.version"]));
  const metricResource = fixture.exports.find(({ resourceMetrics }) => resourceMetrics)?.resourceMetrics[0];
  assert.equal(attributes(metricResource.resource.attributes)["service.name"], "infracodebase-mcp");
  assert.ok(attributes(metricResource.resource.attributes)["service.version"]);
  assert.deepEqual(calls.map((span) => attributes(span.attributes)["infracodebase.failure.kind"]).filter(Boolean).sort(),
    ["authentication", "invalid_arguments", "timeout", "unknown_tool"]);
  const lookup = calls.find((span) => span.traceId === "4bf92f3577b34da6a3ce929d0e0e4736");
  assert.equal(lookup.parentSpanId, "00f067aa0ba902b7");
  assert.ok(spans.some((span) => span.parentSpanId === lookup.spanId && span.name === "GET /workspace-context"));
  const setupSpan = calls.find((span) => span.name === "tools/call setup_workspace");
  assert.deepEqual(spans.filter((span) => span.parentSpanId === setupSpan.spanId).map(({ name }) => name).sort(),
    ["GET /workspace-context", "POST /enterprises/{enterpriseId}/workspaces"]);

  const metrics = fixture.exports.flatMap(({ resourceMetrics = [] }) => resourceMetrics.flatMap(
    ({ scopeMetrics }) => scopeMetrics.flatMap(({ metrics }) => metrics)
  ));
  const operations = metrics.find((metric) => metric.name === "mcp.server.operation.duration");
  const toolPoints = operations.histogram.dataPoints.filter((point) => attributes(point.attributes)["mcp.method.name"] === "tools/call");
  assert.equal(toolPoints.reduce((count, point) => count + Number(point.count), 0), calls.length);
  assert.ok(metrics.some((metric) => metric.name === "http.client.request.duration"));
  assert.ok(metrics.some((metric) => metric.name === "infracodebase.mcp.preflight.duration"));
  const probeConfig = {
    apiUrl: `${fixture.endpoint}/api/v1`, token: fixtureToken, workspaceId: "probe",
    command: process.execPath, args: [entry],
  };
  const passed = await probeMcp(probeConfig);
  assert.equal(passed.outcome, "passed");
  assert.equal(passed.stage, "tools/call");
  const failed = await probeMcp({ ...probeConfig, workspaceId: "unauthorized" });
  assert.equal(failed.outcome, "failed");
  assert.equal(failed.reason, "tool_error");
  assert.equal(await reportProbe({ ...probeConfig, result: passed }), 204);
  assert.deepEqual(fixture.probeReports, [passed]);
  assert.equal(fixture.fleetBatches.flatMap(({ events }) => events).length, 9, "Probe calls cannot inflate fleet counts");
  console.log("✓ stdio discovery, five tool outcomes, two workspace workflows, sanitized fleet and OTLP exports, and an inference-free probe");
} catch (error) {
  if (diagnostics) console.error(diagnostics);
  throw error;
} finally {
  await fixture.close();
}
