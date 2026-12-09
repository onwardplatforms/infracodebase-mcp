import { randomUUID } from "node:crypto";
import type { Config } from "./config.js";
import { VERSION } from "./version.js";

export const fleetFailures = [
  "authentication",
  "permission",
  "rate_limited",
  "timeout",
  "upstream_5xx",
  "upstream_4xx",
  "cancelled",
  "connection_closed",
  "stdio_write_error",
  "protocol_error",
  "unknown_tool",
  "invalid_arguments",
  "tool_error",
  "duplicate_request_id",
  "dns",
  "connection_refused",
  "connection_reset",
  "tls",
  "invalid_api_response",
  "network",
  "api_error",
] as const;
export type FleetFailure = (typeof fleetFailures)[number];

export interface FleetEvent {
  id: string;
  method: string;
  tool?: string;
  failure?: FleetFailure;
  duration_ms: number;
  elapsed_ms: number;
  enterprise_id?: string;
  trace_id?: string;
}

const batchSize = 100;
const intervalMs = 15_000;
const maxDurationMs = 86_400_000;
const disabledValues = new Set(["0", "false", "off", "no"]);

export function fleetAnalyticsDisabled(value: string | undefined): boolean {
  return disabledValues.has(value?.trim().toLowerCase() ?? "");
}

export class FleetAnalytics {
  private readonly startedAt = performance.now();
  private readonly sessionId = randomUUID();
  private readonly url: string;
  private readonly getAccessToken: Config["getAccessToken"];
  private queue: FleetEvent[] = [];
  private enabled: boolean | undefined;
  private pending?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private dropped = 0;
  private readonly policy: Promise<void>;

  constructor(config: Config, private readonly report: (message: string) => void = console.error) {
    this.url = `${config.apiUrl.replace(/\/$/, "")}/mcp/analytics`;
    this.getAccessToken = config.getAccessToken;
    this.policy = this.checkPolicy();
  }

  // Buffer during the policy lookup; discard the buffer if collection is disabled.
  get collecting(): boolean {
    return this.enabled !== false;
  }

  record(event: Omit<FleetEvent, "elapsed_ms">): void {
    if (this.enabled === false) return;
    if (this.queue.length < batchSize) {
      this.queue.push({
        ...event,
        duration_ms: Math.min(maxDurationMs, event.duration_ms),
        elapsed_ms: Math.round(performance.now() - this.startedAt),
      });
    } else {
      this.dropped++;
    }
    if (this.queue.length === batchSize) void this.flush();
  }

  async close(): Promise<void> {
    await this.policy;
    clearInterval(this.timer);
    await this.pending;
    await this.flush();
    if (this.dropped) this.report(`MCP analytics dropped ${this.dropped} events`);
  }

  private async checkPolicy(): Promise<void> {
    try {
      const response = await this.request();
      if (response.ok) this.enabled = (await response.json()).enabled === true;
      else await response.body?.cancel();
    } catch {
      // The deployment may predate analytics or be temporarily unreachable.
    }
    if (this.enabled) {
      if (this.queue.length === batchSize) void this.flush();
      this.timer = setInterval(() => void this.flush(), intervalMs).unref();
    } else {
      this.enabled = false;
      this.queue = [];
    }
  }

  private async request(body?: string): Promise<Response> {
    const token = await this.getAccessToken();
    return fetch(this.url, {
      ...(body === undefined ? {} : { method: "POST", body }),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(body === undefined ? 2_500 : 1_000),
    });
  }

  private async flush(): Promise<void> {
    if (!this.enabled || this.pending || !this.queue.length) return;
    const events = this.queue;
    this.queue = [];
    this.pending = this.send(events);
    try {
      await this.pending;
    } finally {
      this.pending = undefined;
    }
  }

  private async send(events: FleetEvent[]): Promise<void> {
    const payload = JSON.stringify({ session_id: this.sessionId, version: VERSION, events });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await this.request(payload);
        await response.body?.cancel();
        if (response.ok) return;
        if (response.status < 500) break;
      } catch {
        // Retry once with the same event IDs. Analytics must never delay MCP calls.
      }
    }
    this.dropped += events.length;
  }
}
