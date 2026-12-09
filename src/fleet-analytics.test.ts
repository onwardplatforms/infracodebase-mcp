import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FleetAnalytics, fleetAnalyticsDisabled } from "./fleet-analytics.js";

const config = {
  apiUrl: "https://example.test/api/v1",
  authKind: "legacy_token" as const,
  getAccessToken: async () => "fixture",
};
const event = () => ({ id: randomUUID(), method: "tools/call", duration_ms: 7 });
const policyOn = () => Response.json({ enabled: true });

afterEach(() => vi.unstubAllGlobals());

describe("fleet analytics", () => {
  it.each(["0", "false", "OFF", " no "])("honors the %s opt-out", (value) => {
    expect(fleetAnalyticsDisabled(value)).toBe(true);
    expect(fleetAnalyticsDisabled(undefined)).toBe(false);
  });

  it("drops buffered events and turns collection off when the policy request fails", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("offline"));
    vi.stubGlobal("fetch", fetchMock);
    const fleet = new FleetAnalytics(config);
    fleet.record(event());
    await fleet.close();
    expect(fleet.collecting).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([400, 403, 429])("drops HTTP %s batches without retry and reports the loss", async (status) => {
    const fetchMock = vi.fn().mockResolvedValueOnce(policyOn())
      .mockResolvedValueOnce(new Response(null, { status }));
    const report = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const fleet = new FleetAnalytics(config, report);
    fleet.record(event());
    await fleet.close();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenCalledWith("MCP analytics dropped 1 events");
  });

  it("keeps at most one batch queued during a send and clamps duration to the backend limit", async () => {
    let finishSend!: (response: Response) => void;
    const fetchMock = vi.fn().mockResolvedValueOnce(policyOn())
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { finishSend = resolve; }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const report = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const fleet = new FleetAnalytics(config, report);
    for (let i = 0; i < 100; i++) fleet.record({ ...event(), duration_ms: 86_400_001 });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    for (let i = 0; i < 111; i++) fleet.record(event());
    const closed = fleet.close();
    finishSend(new Response(null, { status: 204 }));
    await closed;
    const batches = fetchMock.mock.calls.slice(1).map(([, request]) => JSON.parse(request.body));
    expect(batches.map(({ events }) => events.length)).toEqual([100, 100]);
    expect(batches[0].events[0].duration_ms).toBe(86_400_000);
    expect(report).toHaveBeenCalledWith("MCP analytics dropped 11 events");
  });
});
