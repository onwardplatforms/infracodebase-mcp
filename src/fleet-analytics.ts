import { randomUUID } from "node:crypto";
import type { Config } from "./config.js";
import { VERSION } from "./version.js";

export interface FleetEvent {
  id: string;
  method: string;
  tool?: string;
  failure?: string;
  duration_ms: number;
  elapsed_ms: number;
  enterprise_id?: string;
  trace_id?: string;
}

const batchSize = 100;
const intervalMs = 15_000;

export class FleetAnalytics {
  private readonly startedAt = performance.now();
  private readonly sessionId = randomUUID();
  private readonly url: string;
  private readonly getAccessToken: Config["getAccessToken"];
  private queue: FleetEvent[] = [];
  private enabled: boolean | undefined;
  private pending?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private readonly policy: Promise<void>;

  constructor(config: Config) {
    this.url = `${config.apiUrl.replace(/\/$/, "")}/mcp/analytics`;
    this.getAccessToken = config.getAccessToken;
    this.policy = this.checkPolicy();
  }

  get collecting(): boolean {
    return this.enabled !== false;
  }

  record(event: Omit<FleetEvent, "elapsed_ms">): void {
    if (this.enabled === false) return;
    if (this.queue.length < batchSize) {
      this.queue.push({ ...event, elapsed_ms: Math.round(performance.now() - this.startedAt) });
    }
    if (this.queue.length === batchSize) void this.flush();
  }

  async close(): Promise<void> {
    await this.policy;
    clearInterval(this.timer);
    await this.pending;
    await this.flush();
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
      signal: AbortSignal.timeout(1_000),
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
        if (response.ok || response.status < 500) return;
      } catch {
        // Retry once with the same event IDs. Analytics must never delay MCP calls.
      }
    }
  }
}
