#!/usr/bin/env node
/** Optional agent workflow evaluation. Uses synthetic data and a loopback API. */

import assert from "node:assert/strict";
import {runClaude,runCodex} from "./eval-hosts.mjs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  attributes, connectionId, existingRepo, exportedSpans, fixtureConfig, newRepo, ruleset, startFixture,
} from "./mcp-fixture.mjs";

const host = process.argv[2] ?? "claude";
assert.ok(["claude", "codex"].includes(host), "Pass claude or codex as the agent host");
const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const tasks = [
  {
    name: "find_rulesets",
    prompt: `Which rulesets apply to ${existingRepo}? Use the Infracodebase MCP server and report the ruleset names.`,
    expectedTools: ["get_workspace_context"],
    verify: (result) => assert.match(result, new RegExp(ruleset.name, "i")),
  },
  {
    name: "setup_workspace",
    prompt: `Set up ${newRepo} in Infracodebase. I confirm creating a new workspace named new-repo on main ` +
      "with all required rulesets and no optional rulesets. Use the MCP setup plan first, then apply it. " +
      "Report whether the repository was linked and which ruleset applies.",
    expectedTools: ["plan_workspace_setup", "setup_workspace"],
    verify(result, fixture) {
      assert.match(result, new RegExp(ruleset.name, "i"));
      assert.deepEqual(fixture.workspace, {
        name: "new-repo",
        ruleset_ids: [ruleset.id],
        repository: { connection_id: connectionId, path: "fixture/new-repo", branch: "main" },
      });
    },
  },
];

async function evaluate(task) {
  const cwd = await mkdtemp(join(tmpdir(), "infracodebase-mcp-eval-"));
  let fixture;
  try {
    fixture = await startFixture();
    const env = { ...fixtureConfig(fixture), OTEL_BSP_SCHEDULE_DELAY: "100" };
    const start = performance.now();
    const report = host === "claude"
      ? await runClaude(task.prompt, cwd, env, entry)
      : await runCodex(task.prompt, cwd, env, entry);
    const calls = exportedSpans(fixture).filter((span) => attributes(span.attributes)["mcp.method.name"] === "tools/call")
      .sort((a, b) => BigInt(a.startTimeUnixNano) < BigInt(b.startTimeUnixNano) ? -1 : 1);
    const tools = calls.map((call) => attributes(call.attributes)["gen_ai.tool.name"] ?? "unknown");
    const toolErrors = calls.filter((call) => attributes(call.attributes)["infracodebase.failure.kind"]).length;
    console.log(JSON.stringify({
      host, task: task.name, tools, tool_calls: calls.length, tool_errors: toolErrors,
      duration_ms: Math.round(performance.now() - start), usage: report.usage,
    }));
    assert.equal(report.is_error, false, report.result);
    let previous = -1;
    for (const name of task.expectedTools) {
      const next = tools.indexOf(name, previous + 1);
      assert.ok(next > previous, `Missing expected tool in sequence: ${name}`);
      previous = next;
    }
    assert.equal(toolErrors, 0, "Tool errors during agent workflow");
    task.verify(report.result, fixture);
  } finally {
    await fixture?.close();
    await rm(cwd, { recursive: true, force: true });
  }
}

let failed = false;
for (const task of tasks) {
  try {
    await evaluate(task);
  } catch (error) {
    failed = true;
    // execFile's Error.message can include the full command. Report the child
    // result without printing its argument list or environment.
    let detail = error.cmd ? `Agent host exited (${error.code})` : error.message;
    if (error.stdout) {
      try {
        const report = JSON.parse(error.stdout);
        detail = report.api_error_status ? `HTTP ${report.api_error_status} · ${report.result}` : report.result ?? detail;
      } catch {
        // Keep the exit summary when there is no structured result.
      }
    }
    console.error(`${task.name}: ${detail}`);
  }
}
if (failed) process.exitCode = 1;
