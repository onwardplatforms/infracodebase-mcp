#!/usr/bin/env node
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fork } from "node:child_process";
import { once } from "node:events";
import { createServer, request as loopbackRequest } from "node:http";
import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runClaude, runCodex } from "./eval-hosts.mjs";
import { attributes, exportedSpans, fixtureConfig, startFixture } from "./mcp-fixture.mjs";
import { governanceTasks } from "./governance-tasks.mjs";

const app = resolve(process.env.APP_CHECKOUT ?? "../infracodebase");
const baseline = process.env.BASELINE_MCP_ENTRY;
const candidate = process.env.EVAL_CANDIDATE_ENTRY
  ? resolve(process.env.EVAL_CANDIDATE_ENTRY)
  : fileURLToPath(new URL("../dist/index.js", import.meta.url));
const reportFile = process.env.EVAL_REPORT;
const hosts = (process.env.EVAL_HOSTS ?? "claude,codex").split(",");
const repetitions = Number(process.env.EVAL_REPETITIONS ?? 3);
const concurrency = Number(process.env.EVAL_CONCURRENCY ?? 2);
assert(hosts.length > 0 && hosts.every((h) => ["claude", "codex"].includes(h)));
assert(Number.isInteger(repetitions) && repetitions >= 1 && repetitions <= 10);
assert(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 8);
assert(
  baseline || process.env.EVAL_SMOKE === "1",
  "Set BASELINE_MCP_ENTRY to the MCP build from main.",
);
const variants = baseline
  ? [
      ["main", resolve(baseline)],
      ["candidate", candidate],
    ]
  : [["candidate", candidate]];
const host = fork(join(app, "scripts/serve-agent-eval.ts"), [], {
  cwd: app,
  execArgv: ["--env-file-if-exists=.env", "--import", "tsx"],
  stdio: ["ignore", "ignore", "inherit", "ipc"],
});
let next = 0;
const pending = new Map();
host.on("message", (m) => {
  if (m.id !== undefined) {
    const p = pending.get(m.id);
    pending.delete(m.id);
    if (m.error) p?.reject(Error("Fixture failed: " + m.error));
    else p?.resolve(m.fixture);
  }
});
host.on("exit", () => {
  for (const p of pending.values()) p.reject(Error("Fixture host exited."));
  pending.clear();
});
function seed() {
  const id = next++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    host.send({ id });
  });
}

async function trial(plan, url) {
  const fixture = await seed(),
    task = governanceTasks(fixture).find((t) => t.id === plan.task);
  const cwd = await mkdtemp(join(tmpdir(), "icb-governance-"));
  const collector = await startFixture();
  const requests = [];
  const proxyToken = "icb_pat_" + randomUUID();
  const base = new URL(url);
  assert.equal(base.hostname, "127.0.0.1");
  const proxy = createServer((req, res) => {
    try {
      const path = new URL(req.url, "http://localhost").pathname;
      if (!path.startsWith("/api/v1/")) {
        res.writeHead(404).end();
        return;
      }
      const provided = req.headers.authorization;
      if (provided && provided !== "Bearer " + proxyToken) {
        res.writeHead(401).end();
        return;
      }
      const forwarded = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (
          typeof v === "string" &&
          ![
            "authorization",
            "host",
            "connection",
            "content-length",
            "transfer-encoding",
            "accept-encoding",
            "cookie",
          ].includes(k)
        )
          forwarded.set(k, v);
      }
      if (provided)
        forwarded.set("Authorization", "Bearer " + fixture.personas[task.persona ?? "owner"].token);
      const upstream = loopbackRequest(
        {
          hostname: "127.0.0.1",
          port: Number(base.port),
          method: req.method,
          path: path + new URL(req.url, "http://localhost").search,
          headers: Object.fromEntries(forwarded),
        },
        (response) => {
          requests.push({
            method: req.method,
            path: path.slice("/api/v1".length),
            status: response.statusCode,
          });
          res.writeHead(response.statusCode, response.headers);
          response.on("error", () => res.destroy());
          response.pipe(res);
        },
      );
      upstream.on("error", () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      req.on("aborted", () => upstream.destroy());
      req.pipe(upstream);
    } catch {
      res.writeHead(502).end();
    }
  });
  const result = {
    host: plan.host,
    variant: plan.variant,
    model: plan.host === "claude" ? (process.env.EVAL_CLAUDE_MODEL ?? "sonnet") : "codex-default",
    task: task.id,
    split: task.split,
    repeat: plan.repeat,
    success: false,
  };
  const started = Date.now();
  try {
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    const env = {
      ...fixtureConfig(collector),
      INFRACODEBASE_TOKEN: proxyToken,
      INFRACODEBASE_API_URL: "http://127.0.0.1:" + proxy.address().port + "/api/v1",
      INFRACODEBASE_MCP_ANALYTICS: "0",
    };
    // Only the loopback proxy holds the real database credential.
    const prepare = async (path, method, body, headers = {}) =>
      fetch(url + path, {
        method,
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + fixture.personas.owner.token,
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const taskPrompt = task.prepare ? await task.prepare(prepare) : task.prompt;
    const prompt =
      "Use the Infracodebase MCP server for this governance task. Enterprise ID " +
      fixture.enterprise.id +
      ". " +
      taskPrompt;
    let response;
    try {
      response = await (plan.host === "claude" ? runClaude : runCodex)(
        prompt,
        cwd,
        env,
        plan.entry,
      );
    } catch (error) {
      result.host_error = error.killed ? "timeout" : "host_exit";
      result.exit_code = error.code;
      // Only classify provider failures. Child command lines and output can contain credentials.
      let diagnostic = String(error.stderr ?? "");
      if (plan.host === "claude") {
        try {
          const report = JSON.parse(error.stdout);
          if (/^[a-z_]{1,60}$/.test(report.subtype)) result.subtype = report.subtype;
          if (Number.isInteger(report.api_error_status))
            result.api_status = report.api_error_status;
          diagnostic += " " + (report.result ?? "") + " " + (report.subtype ?? "");
          result.usage = report.usage;
        } catch {
          /* Non-JSON CLI failures are classified by stderr. */
        }
      } else {
        const events = String(error.stdout ?? "")
          .split("\n")
          .flatMap((line) => {
            try {
              return [JSON.parse(line)];
            } catch {
              return [];
            }
          });
        diagnostic +=
          " " +
          events
            .filter((e) => e.type === "error" || e.type === "turn.failed")
            .map((e) => e.message ?? e.error?.message ?? "")
            .join(" ");
      }
      if (
        /rate.limit|usage.limit|hit your limit|out of.*usage|quota|limit.*reset/i.test(diagnostic)
      )
        result.host_error = "rate_limit";
      else if (/budget|max.turns/i.test(diagnostic)) {
        delete result.host_error;
        result.outcome = "budget_or_turn_limit";
      } else if (
        /invalid.api.key|authentication|log in|not logged|unauthorized|sign in/i.test(diagnostic)
      )
        result.host_error = "authentication";
      else if (/credit balance|billing/i.test(diagnostic)) result.host_error = "billing";
      else if (/overloaded|unavailable|server.error/i.test(diagnostic))
        result.host_error = "provider_unavailable";
      return result;
    }
    result.usage = response.usage;
    if (response.is_error) {
      result.host_error = "incomplete";
      return result;
    }
    const get = async (path) => {
      const r = await fetch(url + path, {
        headers: {
          Authorization:
            "Bearer " +
            fixture.personas[path.startsWith("/me") ? (task.persona ?? "owner") : "owner"].token,
        },
      });
      if (!r.ok) throw Error("Verifier read failed: " + r.status);
      return r.json();
    };
    result.success = Boolean(await task.verify({ answer: response.result, requests, get }));
    return result;
  } finally {
    const calls = exportedSpans(collector).filter(
      (s) => attributes(s.attributes)["mcp.method.name"] === "tools/call",
    );
    result.tool_calls = calls.length;
    result.tool_errors = calls.filter(
      (s) => attributes(s.attributes)["infracodebase.failure.kind"],
    ).length;
    result.invalid_arguments = calls.filter(
      (s) => attributes(s.attributes)["infracodebase.failure.kind"] === "invalid_arguments",
    ).length;
    result.invalid_requests = requests.filter((r) => [400, 422].includes(r.status)).length;
    result.denials = requests.filter((r) => [401, 403].includes(r.status)).length;
    result.http_calls = requests.length;
    result.duration_ms = Date.now() - started;
    await Promise.all([
      new Promise((done) => proxy.close(done)),
      collector.close(),
      rm(cwd, { recursive: true, force: true }),
    ]);
  }
}
try {
  const { url } = await Promise.race([
    once(host, "message").then(([m]) => m),
    once(host, "exit").then(() => {
      throw Error("Fixture host failed to start");
    }),
  ]);
  const probe = await seed();
  const response = await fetch(
    url + "/enterprises/" + probe.enterprise.id + "/workspaces/" + probe.workspaces[0].id,
    {
      headers: { Authorization: "Bearer " + probe.personas.owner.token },
    },
  );
  assert(
    response.ok && response.headers.get("etag"),
    "The fixture API must return an authorized, versioned workspace before running model trials.",
  );
  const catalog = governanceTasks(probe);
  assert(
    catalog.length >= 50 &&
      catalog.length <= 100 &&
      new Set(catalog.map((t) => t.id)).size === catalog.length,
  );
  const filter = process.env.EVAL_TASKS?.split(",");
  const selected = catalog.filter((t) => !filter || filter.includes(t.id));
  assert(selected.length && (!filter || filter.length === selected.length), "Unknown eval task");
  const jobs = [];
  for (let repeat = 1; repeat <= repetitions; repeat++)
    for (const t of selected)
      for (const h of hosts)
        for (const [variant, entry] of variants)
          jobs.push({ host: h, variant, entry, task: t.id, repeat });
  const rows = [];
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      for (let job; (job = jobs.shift()); ) {
        const row = await trial(job, url);
        rows.push(row);
        const line = JSON.stringify(row) + "\n";
        if (reportFile) await appendFile(reportFile, line);
        process.stdout.write(line);
      }
    }),
  );
  function aggregate(rows) {
    const sum = (f) => rows.reduce((n, r) => n + f(r), 0);
    const calls = sum((r) => r.tool_calls),
      http = sum((r) => r.http_calls);
    return {
      runs: rows.length,
      success: sum((r) => Number(r.success)) / rows.length,
      tools_per_task: calls / rows.length,
      tokens_per_task:
        sum(
          (r) =>
            (r.usage?.input_tokens ?? 0) +
            (r.usage?.output_tokens ?? 0) +
            (r.usage?.cache_creation_input_tokens ?? 0) +
            (r.usage?.cache_read_input_tokens ?? 0),
        ) / rows.length,
      invalid_arguments_per_tool_call: calls ? sum((r) => r.invalid_arguments) / calls : 0,
      denials_per_request: http ? sum((r) => r.denials) / http : 0,
      host_errors: sum((r) => Number(Boolean(r.host_error))),
    };
  }
  for (const h of hosts)
    for (const split of [...new Set(selected.map((t) => t.split))]) {
      const comparison = {};
      for (const [v] of variants)
        comparison[v] = aggregate(
          rows.filter((r) => r.host === h && r.variant === v && r.split === split),
        );
      console.log(JSON.stringify({ host: h, split, comparison }));
      if (
        comparison.candidate.host_errors ||
        (comparison.main && comparison.candidate.success < comparison.main.success)
      )
        process.exitCode = 1;
    }
} finally {
  if (host.connected) host.disconnect();
}
