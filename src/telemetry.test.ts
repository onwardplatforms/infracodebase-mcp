import { describe, expect, it } from "vitest";
import { fleetFailures } from "./fleet-analytics.js";
import { apiRouteTemplate, classifyApiError } from "./telemetry.js";

describe("MCP operation telemetry", () => {
  it.each([
    [{ status: 401 }, "authentication"],
    [{ status: 403 }, "permission"],
    [{ status: 408 }, "timeout"],
    [{ status: 429 }, "rate_limited"],
    [{ status: 400 }, "upstream_4xx"],
    [{ status: 503 }, "upstream_5xx"],
    [{ status: 504 }, "timeout"],
    [{ name: "ApiTimeoutError" }, "timeout"],
    [{ name: "AbortError" }, "cancelled"],
    [new SyntaxError("invalid payload"), "invalid_api_response"],
    [{ cause: { code: "ENOTFOUND" } }, "dns"],
    [{ cause: { code: "ECONNREFUSED" } }, "connection_refused"],
    [{ cause: { code: "ECONNRESET" } }, "connection_reset"],
    [{ cause: { code: "CERT_HAS_EXPIRED" } }, "tls"],
    [{ cause: { code: "unexpected" } }, "network"],
    [new TypeError("fetch"), "network"],
    [new Error("unknown"), undefined],
  ])("classifies %j as %s", (error, expected) => {
    expect(classifyApiError(error)).toBe(expected);
  });

  it("replaces workspace, evaluation ref, query values and unrecognized paths", () => {
    expect(apiRouteTemplate("/enterprises/private-id/workspaces/my-repo/compliance/evaluations/feature%2Fwork?ref=secret"))
      .toBe("/enterprises/{enterpriseId}/workspaces/{workspaceId}/compliance/evaluations/{ref}");
    expect(apiRouteTemplate("/workspace-context?workspace_id=private")).toBe("/workspace-context");
    expect(apiRouteTemplate("/private/unknown/path")).toBe("_OTHER");
  });

  it("matches the backend mcpAnalyticsBatch failure enum in infracodebase#1730", () => {
    expect(fleetFailures).toEqual([
      "authentication", "permission", "rate_limited", "timeout", "upstream_5xx",
      "upstream_4xx", "cancelled", "connection_closed", "stdio_write_error", "protocol_error",
      "unknown_tool", "invalid_arguments", "tool_error", "duplicate_request_id", "dns",
      "connection_refused", "connection_reset", "tls", "invalid_api_response", "network", "api_error",
    ]);
  });
});
