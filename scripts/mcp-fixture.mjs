import { createServer } from "node:http";
import { once } from "node:events";

export const existingRepo = "https://github.com/fixture/existing";
export const newRepo = "https://github.com/fixture/new-repo";
export const ruleset = { id: "rule-private-fixture", name: "Require Encrypted Storage", required: true };
export const enterpriseId = "enterprise-private-fixture";
export const connectionId = "connection-private-fixture";
export const workspaceId = "workspace-private-fixture";
export const fixtureToken = "icb_pat_fixture_secret";

async function jsonBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString());
}

export async function startFixture() {
  const exports = [];
  const fleetBatches = [];
  const probeReports = [];
  let fleetEnabled = false;
  let workspace;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://fixture");
    const path = url.pathname;
    const reply = (result, status = 200) => response.writeHead(status, {
      "content-type": "application/json",
    }).end(JSON.stringify(result));
    try {
      if (path === "/v1/metrics" || path === "/v1/traces") {
        exports.push(await jsonBody(request));
        return reply({});
      }
      if (request.headers.authorization !== `Bearer ${fixtureToken}`) {
        return reply({ message: "Unauthenticated" }, 401);
      }
      if (path === "/api/v1/mcp/analytics") {
        if (request.method === "GET") return reply({ enabled: fleetEnabled });
        if (!fleetEnabled) return response.writeHead(204).end();
        fleetBatches.push(await jsonBody(request));
        return response.writeHead(204).end();
      }
      if (path === "/api/v1/mcp/analytics/probe") {
        probeReports.push(await jsonBody(request));
        return response.writeHead(204).end();
      }
      if (path === "/api/v1/me") return reply({ enterprises: [{ id: enterpriseId }] });
      if (path === "/api/v1/workspace-context") {
        const repo = url.searchParams.get("repo_url");
        const id = url.searchParams.get("workspace_id");
        if (id === "unauthorized") return reply({ message: "private API error" }, 401);
        if (id === "probe") return reply({ status: "linked", workspace: { id } });
        if (id === "slow") return reply({ message: "private gateway timeout" }, 504);
        if (repo === existingRepo || (workspace && (repo === newRepo || id === workspaceId))) {
          return reply({ status: "linked", rulesets: [ruleset], workspace: { id: workspaceId } });
        }
        if (repo === newRepo) return reply({ status: "unlinked", owner: "fixture", name: "new-repo" });
      }
      if (path === "/api/v1/enterprises") return reply({ data: [{ id: enterpriseId, name: "Fixture" }] });
      const base = `/api/v1/enterprises/${enterpriseId}`;
      if (path === `${base}/integrations/vcs/connections`) {
        return reply({ data: [{ id: connectionId, provider: "github", account: "fixture" }] });
      }
      if (path === `${base}/integrations/vcs/connections/${connectionId}/repos`) {
        return reply({ data: [{ path: "fixture/new-repo", default_branch: "main", web_url: newRepo }] });
      }
      if (path === `${base}/resources`) return reply({ rulesets: [ruleset] });
      if (path === `${base}/workspaces` && request.method === "GET") return reply({ data: [] });
      if (path === `${base}/workspaces` && request.method === "POST") {
        if (workspace) return reply({ message: "Workspace already exists" }, 409);
        workspace = await jsonBody(request);
        return reply({ repository_linked: true, workspace: { id: workspaceId } }, 201);
      }
      return reply({ message: "Fixture route not found" }, 404);
    } catch {
      return reply({ message: "Invalid fixture request" }, 400);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  return {
    endpoint,
    exports,
    fleetBatches,
    probeReports,
    set fleetEnabled(value) { fleetEnabled = value; },
    get workspace() { return workspace; },
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

export function fixtureConfig(fixture, endpoint = fixture.endpoint) {
  return {
    INFRACODEBASE_TOKEN: fixtureToken,
    INFRACODEBASE_API_URL: `${fixture.endpoint}/api/v1`,
    INFRACODEBASE_OTEL_ENABLED: "1",
    OTEL_SDK_DISABLED: "false",
    OTEL_TRACES_SAMPLER: "always_on",
    OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${endpoint}/v1/traces`,
    OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: `${endpoint}/v1/metrics`,
    OTEL_EXPORTER_OTLP_HEADERS: "",
    OTEL_EXPORTER_OTLP_TRACES_HEADERS: "",
    OTEL_EXPORTER_OTLP_METRICS_HEADERS: "",
    OTEL_RESOURCE_ATTRIBUTES: "",
  };
}

export function attributes(items) {
  return Object.fromEntries(items.map(({ key, value }) => [key, Object.values(value)[0]]));
}

export function exportedSpans(fixture) {
  return fixture.exports.flatMap(({ resourceSpans = [] }) => resourceSpans.flatMap(
    ({ scopeSpans }) => scopeSpans.flatMap(({ spans }) => spans)
  ));
}
