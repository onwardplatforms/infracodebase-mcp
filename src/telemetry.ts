import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  context, metrics, propagation, ROOT_CONTEXT, SpanKind,
  SpanStatusCode, trace, type Attributes, type Histogram, type Span,
} from "@opentelemetry/api";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  isJSONRPCErrorResponse, isJSONRPCNotification, isJSONRPCRequest, isJSONRPCResultResponse,
  SUPPORTED_PROTOCOL_VERSIONS, type JSONRPCMessage, type RequestId,
} from "@modelcontextprotocol/sdk/types.js";
import type { FleetAnalytics, FleetFailure } from "./fleet-analytics.js";
import { VERSION } from "./version.js";

const name = "@infracodebase/mcp";
const tracer = trace.getTracer(name, VERSION);
function createInstruments() {
  const meter = metrics.getMeter(name, VERSION);
  return {
    mcp: meter.createHistogram("mcp.server.operation.duration", {
      unit: "s",
      advice: { explicitBucketBoundaries: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300] },
    }),
    api: meter.createHistogram("http.client.request.duration", { unit: "s" }),
    preflight: meter.createHistogram("infracodebase.mcp.preflight.duration", { unit: "s" }),
    transportErrors: meter.createCounter("infracodebase.mcp.transport.errors", { unit: "{error}" }),
  };
}

let instruments: ReturnType<typeof createInstruments> | undefined;

export function enableTelemetry(): void {
  instruments = createInstruments();
}

const activeCall = new AsyncLocalStorage<Operation>();
const fleetMethods = new Set(["initialize", "tools/list", "tools/call"]);
const methods = new Set([...fleetMethods, "ping"]);
const callerErrorCodes = new Set([-32700, -32600, -32601, -32602, -32002]);

interface Operation {
  start: number;
  span: Span;
  attributes: Attributes;
  toolStarted?: boolean;
  unknownTool?: boolean;
  failure?: FleetFailure;
  enterprises?: Set<string>;
}

function finish(operation: Operation, duration: Histogram | undefined, failure?: FleetFailure, isError = true) {
  if (failure) {
    // Keep the reliability classification even when the MCP convention excludes
    // a caller mistake from server errors.
    operation.attributes["infracodebase.failure.kind"] = failure;
    if (isError) {
      operation.attributes["error.type"] ??= failure;
      operation.span.setStatus({ code: SpanStatusCode.ERROR });
    }
  }
  duration?.record((performance.now() - operation.start) / 1000, operation.attributes);
  operation.span.setAttributes(operation.attributes).end();
}

/** Observe decoded requests and replies, including calls rejected by the SDK. */
export class ObservedStdioTransport extends StdioServerTransport {
  private readonly pending = new Map<RequestId, Operation>();
  private protocolVersion?: string;

  constructor(private readonly tools: ReadonlySet<string>, private readonly fleet?: FleetAnalytics) {
    super();
  }

  override async start(): Promise<void> {
    const receive = this.onmessage;
    const reportError = this.onerror;
    const close = this.onclose;
    this.onmessage = (message) => {
      if (isJSONRPCNotification(message) && message.method === "notifications/cancelled") {
        const id = message.params?.requestId;
        if (typeof id === "number" || typeof id === "string") this.complete(id, "cancelled");
      }
      if (!isJSONRPCRequest(message) || (!instruments && !this.fleet?.collecting)) {
        receive?.(message);
        return;
      }
      const method = methods.has(message.method) ? message.method : "_OTHER";
      const requestedTool = message.params?.name;
      const tool = method === "tools/call" && typeof requestedTool === "string" && this.tools.has(requestedTool)
        ? requestedTool : undefined;
      const attributes: Attributes = { "mcp.method.name": method, "network.transport": "pipe" };
      if (this.protocolVersion) attributes["mcp.protocol.version"] = this.protocolVersion;
      if (method === "tools/call") attributes["gen_ai.operation.name"] = "execute_tool";
      if (tool) attributes["gen_ai.tool.name"] = tool;
      const parent = propagation.extract(ROOT_CONTEXT, message.params?._meta);
      const span = tracer.startSpan(tool ? `${method} ${tool}` : method, { kind: SpanKind.SERVER, attributes }, parent);
      const operation = {
        start: performance.now(), span, attributes,
        unknownTool: method === "tools/call" && typeof requestedTool === "string" && !tool,
      };
      const previous = this.pending.get(message.id);
      if (previous) this.complete(message.id, "duplicate_request_id");
      this.pending.set(message.id, operation);
      activeCall.run(operation, () => context.with(trace.setSpan(parent, span), () => receive?.(message)));
    };
    this.onerror = (error) => {
      instruments?.transportErrors.add(1, { "error.type": "stdio_read_error" });
      reportError?.(error);
    };
    this.onclose = () => {
      this.finishPending();
      close?.();
    };
    await super.start();
  }

  override async send(message: JSONRPCMessage): Promise<void> {
    const reply = isJSONRPCErrorResponse(message) || isJSONRPCResultResponse(message);
    const operation = reply && message.id !== undefined ? this.pending.get(message.id) : undefined;
    try {
      await super.send(message);
    } catch (error) {
      if (operation && reply && message.id !== undefined && this.pending.get(message.id) === operation) {
        this.complete(message.id, "stdio_write_error");
      }
      throw error;
    }
    if (!operation || !reply || message.id === undefined || this.pending.get(message.id) !== operation) return;

    const isTool = operation.attributes["mcp.method.name"] === "tools/call";
    if (isJSONRPCErrorResponse(message)) {
      const code = message.error.code;
      const callerError = callerErrorCodes.has(code);
      const failure = isTool && callerError
        ? (operation.unknownTool ? "unknown_tool" : "invalid_arguments")
        : "protocol_error";
      if (callerError || code === -32603) operation.attributes["rpc.status_code"] = String(code);
      this.complete(message.id, failure, !callerError);
    } else if (isTool && message.result?.isError === true) {
      const failure = operation.toolStarted
        ? operation.failure ?? "tool_error"
        : operation.unknownTool ? "unknown_tool" : "invalid_arguments";
      operation.attributes["error.type"] = "tool_error";
      this.complete(message.id, failure);
    } else {
      const version = message.result.protocolVersion;
      if (operation.attributes["mcp.method.name"] === "initialize" && typeof version === "string"
        && SUPPORTED_PROTOCOL_VERSIONS.includes(version)) {
        this.protocolVersion = version;
        operation.attributes["mcp.protocol.version"] = version;
      }
      this.complete(message.id);
    }
  }

  finishPending(): void {
    for (const id of this.pending.keys()) this.complete(id, "connection_closed");
  }

  private complete(id: RequestId, failure?: FleetFailure, isError = true) {
    const operation = this.pending.get(id);
    if (!operation) return;
    this.pending.delete(id);
    finish(operation, instruments?.mcp, failure, isError);
    const method = operation.attributes["mcp.method.name"] as string;
    if (this.fleet?.collecting && fleetMethods.has(method)) {
      const spanContext = operation.span.spanContext();
      this.fleet.record({
        id: randomUUID(),
        method,
        tool: operation.attributes["gen_ai.tool.name"] as string | undefined,
        failure,
        duration_ms: Math.round(performance.now() - operation.start),
        enterprise_id: operation.enterprises?.size === 1 ? [...operation.enterprises][0] : undefined,
        trace_id: (spanContext.traceFlags & 1) !== 0 && trace.isSpanContextValid(spanContext) ? spanContext.traceId : undefined,
      });
    }
  }
}

export function markToolStarted(): void {
  const operation = activeCall.getStore();
  if (operation) operation.toolStarted = true;
}

export function markToolFailure(error: unknown): void {
  const operation = activeCall.getStore();
  if (operation) operation.failure = (error instanceof Error && apiFailures.get(error)) || "tool_error";
}

const apiFailures = new WeakMap<Error, FleetFailure>();

const networkErrors = new Map<string, FleetFailure>([
  ["ENOTFOUND", "dns"], ["EAI_AGAIN", "dns"], ["ECONNREFUSED", "connection_refused"],
  ["ECONNRESET", "connection_reset"], ["UND_ERR_SOCKET", "connection_reset"],
  ["ETIMEDOUT", "timeout"], ["UND_ERR_CONNECT_TIMEOUT", "timeout"],
  ["UND_ERR_HEADERS_TIMEOUT", "timeout"], ["UND_ERR_BODY_TIMEOUT", "timeout"],
  ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "tls"], ["SELF_SIGNED_CERT_IN_CHAIN", "tls"],
  ["DEPTH_ZERO_SELF_SIGNED_CERT", "tls"], ["CERT_HAS_EXPIRED", "tls"],
  ["ERR_TLS_CERT_ALTNAME_INVALID", "tls"],
]);

export function classifyApiError(error: unknown): FleetFailure | undefined {
  const e = error as { status?: number; name?: string; cause?: { code?: string } } | null;
  if (e?.status === 401 || e?.name === "SignInRequiredError") return "authentication";
  if (e?.status === 403) return "permission";
  if (e?.status === 429) return "rate_limited";
  if (e?.status === 408 || e?.status === 504 || (e?.name === "TimeoutError" || e?.name === "ApiTimeoutError")) return "timeout";
  if (typeof e?.status === "number") return e.status >= 500 ? "upstream_5xx" : "upstream_4xx";
  if (e?.name === "AbortError") return "cancelled";
  if (e?.name === "SyntaxError") return "invalid_api_response";
  if (e?.cause?.code) return networkErrors.get(e.cause.code) ?? "network";
  if (error instanceof TypeError) return "network";
}

// Generate route templates from this allowlist so IDs, refs and query values
// can never appear in exported telemetry. Unrecognised paths use one bucket.
const routes = [
  "/me", "/workspace-context", "/build-context", "/build-rules", "/enterprises", "/enterprises/{enterpriseId}/workspaces",
  "/enterprises/{enterpriseId}/rulesets/{rulesetId}",
  "/enterprises/{enterpriseId}/resources", "/enterprises/{enterpriseId}/modules",
  "/enterprises/{enterpriseId}/modules/{moduleId}/versions/{version}",
  "/enterprises/{enterpriseId}/integrations/vcs/connections",
  "/enterprises/{enterpriseId}/integrations/vcs/connections/{connectionId}/repos",
  "/enterprises/{enterpriseId}/workspaces/{workspaceId}",
  ...["rulesets", "repository", "resources", "compliance/eval-spec", "compliance/evaluations",
    "compliance/evaluations/{ref}", "compliance/evaluations/{ref}/findings"].map(
    (suffix) => `/enterprises/{enterpriseId}/workspaces/{workspaceId}/${suffix}`
  ),
].map((template) => ({ template, pattern: new RegExp(`^${template.replace(/\{\w+\}/g, "[^/]+")}$`) }));

export function apiRouteTemplate(path: string): string {
  const pathname = path.split("?", 1)[0];
  return routes.find(({ pattern }) => pattern.test(pathname))?.template ?? "_OTHER";
}

export async function observeApi<T>(
  method: string,
  path: string,
  headers: Record<string, string>,
  request: (recordStatus: (status: number) => void) => Promise<T>
): Promise<T> {
  const toolCall = activeCall.getStore();
  if (!instruments && !toolCall) return request(() => {});
  const duration = instruments?.api;
  const pathname = path.split("?", 1)[0];
  const route = apiRouteTemplate(pathname);
  const attributes: Attributes = { "http.request.method": method, "url.template": route };
  const operation = { attributes, start: performance.now(), span: tracer.startSpan(`${method} ${route}`, {
    kind: SpanKind.CLIENT, attributes,
  }) };
  const apiContext = trace.setSpan(context.active(), operation.span);
  if (trace.isSpanContextValid(operation.span.spanContext())) {
    propagation.inject(apiContext, headers);
  }
  return context.with(apiContext, async () => {
    try {
      const result = await request((status) => { attributes["http.response.status_code"] = status; });
      finish(operation, duration);
      if (toolCall) {
        // Use successful, enterprise-scoped requests as hints. Ingestion checks membership again.
        const context = pathname === "/workspace-context"
          ? result as { status?: string; workspace?: { enterprise?: { id?: unknown } } } | null
          : undefined;
        const enterprise = context?.status === "linked"
          ? context.workspace?.enterprise?.id
          : /^\/enterprises\/([a-z0-9_-]{1,128})(?:\/|$)/i.exec(pathname)?.[1];
        if (typeof enterprise === "string" && /^[a-z0-9_-]{1,128}$/i.test(enterprise)) {
          (toolCall.enterprises ??= new Set()).add(enterprise);
        }
      }
      return result;
    } catch (error) {
      const status = attributes["http.response.status_code"];
      if (typeof status === "number" && status >= 400) attributes["error.type"] = String(status);
      const failure = classifyApiError(error) ?? "api_error";
      if (error instanceof Error) apiFailures.set(error, failure);
      finish(operation, duration, failure);
      throw error;
    }
  });
}

export async function observePreflight<T>(verify: () => Promise<T>): Promise<T> {
  if (!instruments) return verify();
  const duration = instruments.preflight;
  const operation = { attributes: {}, start: performance.now(), span: tracer.startSpan("api preflight") };
  return context.with(trace.setSpan(context.active(), operation.span), async () => {
    try {
      const result = await verify();
      finish(operation, duration);
      return result;
    } catch (error) {
      finish(operation, duration, classifyApiError(error) ?? "api_error");
      throw error;
    }
  });
}
