import { describe, it, expect, vi } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ApiError, type InfracodebaseClient } from "./client.js";
import { registerManifestTools } from "./manifest.js";
import fullSnapshot from "./fixtures/manifest.json" with { type: "json" };

// These tests cover the per-operation catalog a server from before grouped
// tools serves: the same manifest without the grouped keys.
const groupedKeys = ["grouped_tools", "hand_written_tools", "by_id", "legacy_aliases", "toolsets", "server_instructions"];
const snapshot = Object.fromEntries(
  Object.entries(fullSnapshot).filter(([key]) => !groupedKeys.includes(key)),
) as unknown as typeof fullSnapshot;

function setup(payload: unknown) {
  const handlers = new Map<string, (input: Record<string, unknown>) => Promise<any>>();
  const registered = new Set<string>();
  const load = vi.fn();
  const server = {
    registerResource: vi.fn(),
    registerTool: (
      name: string,
      _metadata: unknown,
      fn: (input: Record<string, unknown>) => Promise<any>,
    ) => handlers.set(name, fn),
  };
  const client = { getManifest: vi.fn(async () => payload), callManifestResource: vi.fn() };
  const start = () =>
    registerManifestTools(
      server as unknown as McpServer,
      client as unknown as InfracodebaseClient,
      registered,
      { known: new Set(["core"]), load },
    );
  return { start, client, handlers, registered, load };
}
it("rechecks the instance before a grouped tool runs from the bundled snapshot", async () => {
  const s = setup(fullSnapshot);
  s.client.getManifest.mockRejectedValueOnce(new TypeError("fetch failed"));
  await s.start();
  s.client.getManifest.mockResolvedValue({ ...fullSnapshot, tools: [] });
  const result = await s.handlers.get("list_rulesets")!({ enterprise_id: "ent" });
  expect(result.isError).toBe(true);
  expect(s.client.callManifestResource).not.toHaveBeenCalled();
});

it("serves one tool per operation when INFRACODEBASE_CATALOG is operations", async () => {
  vi.stubEnv("INFRACODEBASE_CATALOG", "operations");
  try {
    const s = setup(fullSnapshot);
    await s.start();
    expect(s.handlers.has("list_rulesets")).toBe(false);
    expect(s.handlers.has("search")).toBe(true);
  } finally {
    vi.unstubAllEnvs();
  }
});

describe("manifest negotiation", () => {
  it("uses only the legacy adapter set for a supported instance without a manifest", async () => {
    const s = setup(null);
    s.client.getManifest.mockRejectedValue(new ApiError(404, "", "/mcp/manifest"));
    await s.start();
    expect(s.load).toHaveBeenCalledWith(new Set(["all"]));
    expect(s.handlers.size).toBe(0);
  });
  it.each([
    { ...snapshot, schema_version: 2 },
    { ...snapshot, min_package_version: "999.0.0" },
    { ...snapshot, tools: [{ name: "broken" }] },
  ])("refuses incompatible metadata before registration", async (bad) => {
    const s = setup(bad);
    await expect(s.start()).rejects.toThrow();
    expect(s.handlers.size).toBe(0);
  });
  it("keeps new core operations searchable without expanding the default tool list", async () => {
    const entry = snapshot.tools.find((t) => t.name === "search")!;
    const extra = { ...entry, name: "future_discovery", operation_id: "future.discovery" };
    const s = setup({ ...snapshot, tools: [entry, extra] });
    await s.start();
    expect(s.handlers.has("search")).toBe(true);
    expect(s.handlers.has(extra.name)).toBe(false);
    const found = await s.handlers.get("search_operations")!({ query: "future.discovery" });
    expect(JSON.parse(found.content[0].text)).toMatchObject([
      { operation_id: extra.operation_id, loaded: false },
    ]);
  });
  it("rechecks the instance before a snapshot binding can execute", async () => {
    const s = setup(snapshot);
    s.client.getManifest.mockRejectedValueOnce(new TypeError("fetch failed"));
    await s.start();
    s.client.getManifest.mockResolvedValue({ ...snapshot, tools: [] });
    const result = await s.handlers.get("call_operation")!({
      operation_id: "enterprise_rulesets.update",
      arguments: { enterprise_id: "ent", ruleset_id: "rs", etag: '"old"', title: "Old edit" },
    });
    expect(result.isError).toBe(true);
    expect(s.client.callManifestResource).not.toHaveBeenCalled();
  });
  it("forwards a proposal, a conditional patch and a declared empty result", async () => {
    const edit = snapshot.tools.find((t) => t.name === "update_enterprise_ruleset")!;
    const empty = {
      ...edit,
      name: "approve_fixture",
      operation_id: "fixture.approve",
      outputSchema: undefined,
      binding: { ...edit.binding, success: { "204": { body: "empty" } } },
    };
    const s = setup({ ...snapshot, tools: [empty] });
    await s.start();
    const call = () =>
      s.handlers.get("call_operation")!({
        operation_id: "fixture.approve",
        arguments: { enterprise_id: "my/ent", ruleset_id: "rs", etag: '"seen"', title: "Reviewed" },
      });
    s.client.callManifestResource.mockRejectedValueOnce(
      new ApiError(
        403,
        JSON.stringify({
          code: "approval_requires_person",
          message: "Review the proposal.",
          remedy: { kind: "approve_in_product", action_url: "https://example.test/run" },
        }),
        "/fixture",
      ),
    );
    const denial = await call();
    expect(denial.content[0].text).toContain("https://example.test/run");
    expect(denial.structuredContent.remedy.kind).toBe("approve_in_product");
    s.client.callManifestResource.mockResolvedValue({ status: 204, data: undefined, etag: null });
    expect(await call()).toMatchObject({ content: [{ type: "text", text: "Completed." }] });
    expect(s.client.callManifestResource).toHaveBeenCalledWith(
      "PATCH",
      "/enterprises/my%2Fent/rulesets/rs",
      { "If-Match": '"seen"' },
      { title: "Reviewed" },
    );
  });
});

it("browses the credential's catalog without downloading every schema and pages ranked results", async () => {
  const s = setup(snapshot);
  await s.start();
  const search = s.handlers.get("search_operations")!;
  const catalog = await search({});
  expect(
    catalog.structuredContent.toolsets.flatMap((group: { tools: string[] }) => group.tools),
  ).toHaveLength(
    // Operations that return a one-time secret are never offered through MCP.
    snapshot.tools.filter((t) => !(t as { returns_secret?: true }).returns_secret).length,
  );
  expect(catalog.content[0].text).not.toContain("inputSchema");
  const first = await search({ query: "ruleset", limit: 1 });
  const second = await search({
    query: "ruleset",
    limit: 1,
    cursor: first.structuredContent.next_cursor,
  });
  expect(second.structuredContent.data[0].operation_id).not.toBe(
    first.structuredContent.data[0].operation_id,
  );
  const exact = await search({ query: "enterprise_rulesets.update" });
  expect(exact.structuredContent.data[0]).toMatchObject({
    operation_id: "enterprise_rulesets.update",
    inputSchema: expect.any(Object),
  });
});

it("returns a resource link for an oversized authenticated read without treating it as the resource body", async () => {
  const entry = snapshot.tools.find((tool) => tool.operation_id === "workspace.files.get")!;
  const s = setup({ ...snapshot, tools: [entry] });
  await s.start();
  s.client.callManifestResource.mockResolvedValue({
    status: 200,
    readLink: "https://example.test/api/v1/file",
    etag: '"original"',
    data: {
      object: "resource_link",
      size_bytes: 150000,
      warnings: ["Read the full file through the authenticated API."],
    },
  });
  const result = await s.handlers.get("call_operation")!({
    operation_id: entry.operation_id,
    arguments: { enterprise_id: "ent", workspace_id: "ws", file_path: "main.tf" },
  });
  expect(result.isError).not.toBe(true);
  expect(result.content).toContainEqual(
    expect.objectContaining({ type: "resource_link", uri: "https://example.test/api/v1/file" }),
  );
  expect(result.structuredContent).toMatchObject({ object: "resource_link", size_bytes: 150000 });
});

describe("operations that return a one-time secret", () => {
  const secretOperations = [
    "tokens.rotate",
    "webhooks.create",
    "webhooks.rotate_secret",
    "webhooks.take_ownership",
  ];

  it("are marked in the bundled manifest", () => {
    const marked = snapshot.tools
      .filter((t) => (t as { returns_secret?: true }).returns_secret)
      .map((t) => t.operation_id)
      .sort();
    expect(marked).toEqual(secretOperations);
  });

  it("are never registered as tools, even with every toolset loaded", async () => {
    vi.stubEnv("INFRACODEBASE_TOOLSETS", "all");
    try {
      const s = setup(snapshot);
      await s.start();
      expect(s.handlers.has("list_webhook_endpoints")).toBe(true);
      for (const id of secretOperations) {
        const name = snapshot.tools.find((t) => t.operation_id === id)!.name;
        expect(s.handlers.has(name)).toBe(false);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("refuse through call_operation before any request, so no secret is created", async () => {
    const s = setup(snapshot);
    await s.start();
    for (const id of secretOperations) {
      const result = await s.handlers.get("call_operation")!({
        operation_id: id,
        arguments: { enterprise_id: "ent", endpoint_id: "ep", url: "https://example.com/hook" },
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({
        code: "secret_not_returned",
        message: expect.stringContaining("Do this in Infracodebase instead."),
        operation_id: id,
      });
      expect(JSON.stringify(result)).not.toMatch(/signing_secret|"token"/);
    }
    expect(s.client.callManifestResource).not.toHaveBeenCalled();
  });

  it("show as unavailable in search and are left out of the toolset list", async () => {
    const s = setup(snapshot);
    await s.start();
    const found = await s.handlers.get("search_operations")!({ query: "webhooks.rotate_secret" });
    expect(found.structuredContent.data[0]).toMatchObject({
      operation_id: "webhooks.rotate_secret",
      available: false,
    });
    const groups = await s.handlers.get("search_operations")!({});
    const listed = groups.structuredContent.toolsets.flatMap((g: { tools: string[] }) => g.tools);
    expect(listed).toContain("list_webhook_endpoints");
    expect(listed).not.toContain("rotate_webhook_secret");
    expect(listed).not.toContain("rotate_current_token");
  });
});

it("ranks the operation the words name ahead of ones that only mention them", async () => {
  const s = setup(fullSnapshot);
  await s.start();
  const found = await s.handlers.get("search_operations")!({ query: "create workspace" });
  expect(found.structuredContent.data.data[0]).toMatchObject({ operation_id: "workspaces.create" });
});

it("names the missing ID and where to get it", async () => {
  const s = setup(fullSnapshot);
  await s.start();
  const result = await s.handlers.get("read_operation")!({ operation_id: "modules.list", arguments: {} });
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain("Pass enterprise_id");
  expect(result.content[0].text).toContain("list_enterprises");
  expect(s.client.callManifestResource).not.toHaveBeenCalled();
});
