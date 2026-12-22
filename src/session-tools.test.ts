import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ApiError, type InfracodebaseClient } from "./client.js";
import { registerManifestTools } from "./manifest.js";
import { curatedToolLoader } from "./tools/index.js";
import { forgetContext, rememberContext } from "./session-context.js";
import snapshot from "./fixtures/manifest.json" with { type: "json" };

// Regressions found by driving the package against a linked workspace: the
// repository's IDs, filled in by the session, must not change which call a
// tool makes, and the diagram tools must reach the instance with only the
// arguments each operation takes.

const ENTERPRISE = "0b5e0000-0000-4000-8000-0000000000e1";
const WORKSPACE = "0b5e0000-0000-4000-8000-0000000000a1";
const RULESET = "0b5e0000-0000-4000-8000-0000000000b1";

type Call = { method: string; path: string; body?: Record<string, unknown> };

async function connect(
  respond: (call: Call) => Record<string, unknown> | ApiError,
  roots: string[] = [],
  manifest: unknown = snapshot,
  toolsets: string[] = ["diagrams"],
) {
  const calls: Call[] = [];
  const api = {
    getManifest: vi.fn().mockResolvedValue(manifest),
    callManifestResource: vi.fn(async (method: string, path: string, _h: unknown, body?: Record<string, unknown>) => {
      const call = { method, path, body };
      calls.push(call);
      const data = respond(call);
      if (data instanceof ApiError) throw data;
      return { data, etag: null, status: 200, pageReduced: false };
    }),
  } as unknown as InfracodebaseClient;
  const server = new McpServer({ name: "fixture", version: "1.0.0" });
  const registered = new Set<string>();
  const curated = curatedToolLoader(server, { client: api, workspaceEnterpriseMap: new Map() }, registered);
  await registerManifestTools(server, api, registered, curated, async () => roots);
  const client = new Client({ name: "session-tools", version: "1.0.0" });
  const [s, c] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(s), client.connect(c)]);
  if (toolsets.length) await client.callTool({ name: "enable_toolsets", arguments: { toolsets } });
  const call = async (name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      structuredContent?: Record<string, unknown>;
      content: { type: string; text?: string }[];
    };
  return { calls, call, close: () => Promise.all([client.close(), server.close()]) };
}

afterEach(() => forgetContext());

describe("in a session linked to a workspace", () => {
  const linked = () =>
    rememberContext({
      enterprise: { id: ENTERPRISE, name: "Acme" },
      workspace: { id: WORKSPACE, name: "app-service" },
    });

  it("check_permissions with operations checks them, though the session supplies an enterprise", async () => {
    linked();
    const t = await connect(() => ({ results: [] }));
    try {
      const operations = [
        { operation_id: "workspaces.get", target: { enterprise_id: ENTERPRISE, workspace_id: WORKSPACE } },
      ];
      const checked = await t.call("check_permissions", { operations });
      expect(checked.isError, JSON.stringify(checked.structuredContent)).toBeFalsy();
      expect(t.calls).toEqual([
        { method: "POST", path: "/me/permissions/check", body: expect.objectContaining({ operations }) },
      ]);
      // Without operations it still lists permissions where the session points.
      await t.call("check_permissions", {});
      expect(t.calls[1]).toMatchObject({ method: "GET", path: expect.stringMatching(/^\/me\/permissions\?enterprise_id=/) });
    } finally {
      await t.close();
    }
  });

  it("reads whether a workspace enforces an enterprise ruleset at enterprise scope", async () => {
    linked();
    const t = await connect((c) =>
      c.path.endsWith("/attachment") ? { enforced: true, etag: '"1"' } : { id: RULESET, title: "Baseline" },
    );
    try {
      const read = await t.call("get_ruleset_details", {
        scope: "enterprise",
        enterprise_id: ENTERPRISE,
        workspace_id: WORKSPACE,
        ruleset_id: RULESET,
        include: ["attachment"],
      });
      expect(read.isError, JSON.stringify(read.structuredContent)).toBeFalsy();
      expect(t.calls.map((c) => c.path)).toEqual([
        `/enterprises/${ENTERPRISE}/rulesets/${RULESET}`,
        `/enterprises/${ENTERPRISE}/workspaces/${WORKSPACE}/rulesets/${RULESET}/attachment`,
      ]);
    } finally {
      await t.close();
    }
  });

  it("get_diagram source branch reads the branch with only the operation's arguments", async () => {
    linked();
    const t = await connect(() => ({ diagram: { name: "Branch", nodes: [], edges: [] } }));
    try {
      const read = await t.call("get_diagram", {
        source: "branch",
        branch: "feat/app-service",
        path: ".infracodebase/architecture.json",
      });
      expect(read.isError, JSON.stringify(read.structuredContent)).toBeFalsy();
      expect(t.calls).toHaveLength(1);
      expect(t.calls[0].method).toBe("GET");
      expect(t.calls[0].path).toMatch(
        new RegExp(`^/enterprises/${ENTERPRISE}/workspaces/${WORKSPACE}/diagrams/branch\\?`),
      );
      expect(t.calls[0].path).toContain("branch=feat%2Fapp-service");
      expect(t.calls[0].path).not.toMatch(/source=|root_uri=/);
    } finally {
      await t.close();
    }
  });

  describe("a local diagram", () => {
    let repo: string;
    const file = ".infracodebase/architecture.json";
    const local = JSON.stringify({ name: "Local edits", nodes: [{ id: "users", label: "Users" }], edges: [] }, null, 2);
    function makeRepo() {
      repo = realpathSync(mkdtempSync(path.join(tmpdir(), "icb-diagram-")));
      execFileSync("git", ["init", "-q", "-b", "feat/app-service", repo]);
      mkdirSync(path.join(repo, ".infracodebase"));
      writeFileSync(path.join(repo, file), local);
    }
    afterEach(() => rmSync(repo, { recursive: true, force: true }));

    it("is shown with the session's workspace and left exactly as it was", async () => {
      linked();
      makeRepo();
      const t = await connect(
        (c) =>
          c.path.endsWith("/render")
            ? { mime_type: "image/png", data: Buffer.from("png").toString("base64") }
            : { valid: true, issues: [], score: 80 },
        [pathToFileURL(repo).href],
      );
      try {
        const shown = await t.call("get_diagram", { path: file });
        expect(shown.isError, JSON.stringify(shown.content)).toBeFalsy();
        expect(t.calls.map((c) => c.path)).toEqual([
          `/enterprises/${ENTERPRISE}/workspaces/${WORKSPACE}/diagrams/validate`,
          `/enterprises/${ENTERPRISE}/workspaces/${WORKSPACE}/diagrams/render`,
        ]);
        expect(shown.content.some((p) => p.type === "image")).toBe(true);
        // It says this is the local copy, not the branch.
        expect(shown.structuredContent).toMatchObject({ source: "local", branch: "feat/app-service" });
        expect(shown.content[0].text).toMatch(/^The local working copy of \.infracodebase\/architecture\.json on feat\/app-service/);
        expect(readFileSync(path.join(repo, file), "utf8")).toBe(local);
      } finally {
        await t.close();
      }
    });

    it("returns the instance's refusal instead of an opaque error", async () => {
      linked();
      makeRepo();
      const refusal = new ApiError(
        403,
        JSON.stringify({ code: "feature_not_enabled", message: "Architecture isn't turned on for Acme." }),
        "/diagrams/validate",
      );
      const t = await connect(() => refusal, [pathToFileURL(repo).href]);
      try {
        const shown = await t.call("get_diagram", { path: file });
        expect(shown.isError).toBe(true);
        expect(JSON.stringify(shown.content)).toContain("Architecture isn't turned on for Acme.");
        expect(JSON.stringify(shown.content)).not.toContain("Diagram operation refused");
        expect(readFileSync(path.join(repo, file), "utf8")).toBe(local);
      } finally {
        await t.close();
      }
    });
  });

  const draft = { name: "Draft", nodes: [{ id: "a", label: "A", position: { x: 0, y: 0 } }], edges: [] };
  const sha = "b67270c".padEnd(40, "0");

  it("edit_diagram target branch sends the commit it builds on, its message and the new branch", async () => {
    linked();
    const t = await connect(() => ({ branch: "diagram/test", commit_sha: sha, changed: true }));
    try {
      const saved = await t.call("edit_diagram", {
        target: "branch",
        workspace_id: WORKSPACE,
        branch: "main",
        new_branch: "diagram/test",
        path: ".infracodebase/test.json",
        expected_sha: sha,
        message: "Add the test diagram",
        diagram: draft,
        layout: "keep",
      });
      expect(saved.isError, JSON.stringify(saved.content)).toBeFalsy();
      expect(t.calls).toHaveLength(1);
      expect(t.calls[0].path).toContain(WORKSPACE);
      expect(t.calls[0].body).toMatchObject({
        branch: "main",
        new_branch: "diagram/test",
        path: ".infracodebase/test.json",
        expected_sha: sha,
        message: "Add the test diagram",
      });
    } finally {
      await t.close();
    }
  });

  // Every branch-save test used layout keep, so the default never ran.
  it("edit_diagram target branch with the default layout lays the diagram out, then saves that", async () => {
    linked();
    const laidOut = { ...draft, nodes: [{ id: "a", label: "A", position: { x: 40, y: 80 } }] };
    const t = await connect((c) => (c.path.endsWith("/diagrams/layout") ? { diagram: laidOut } : { branch: "main", commit_sha: sha, changed: true }));
    try {
      const saved = await t.call("edit_diagram", {
        target: "branch",
        workspace_id: WORKSPACE,
        branch: "main",
        path: ".infracodebase/test.json",
        expected_sha: sha,
        message: "Lay it out",
        diagram: draft,
      });
      expect(saved.isError, JSON.stringify(saved.content)).toBeFalsy();
      expect(t.calls.map((c) => c.path.split("/").slice(-2).join("/"))).toEqual(["diagrams/layout", "diagrams/branch"].map((p) => p));
      expect(t.calls[0].body).not.toHaveProperty("expected_sha");
      expect(t.calls[0].body).not.toHaveProperty("message");
      expect(t.calls[1].body).toMatchObject({ diagram: laidOut, expected_sha: sha, message: "Lay it out" });
    } finally {
      await t.close();
    }
  });

  // Another workspace may be in another enterprise: the session's enterprise
  // filled in silently and the read came back "workspace not found".
  it("takes the session's enterprise only for the session's own workspace", async () => {
    linked();
    const other = "0b5e0000-0000-4000-8000-0000000000a2";
    const otherEnterprise = "0b5e0000-0000-4000-8000-0000000000e2";
    const t = await connect((c) =>
      c.path.startsWith("/workspace-context")
        ? { status: "linked", workspace: { id: other, enterprise: { id: otherEnterprise } } }
        : { diagram: draft, commit_sha: sha },
    );
    try {
      const own = await t.call("get_diagram", { source: "branch", branch: "main", path: ".infracodebase/t.json" });
      expect(own.isError, JSON.stringify(own.content)).toBeFalsy();
      expect(t.calls[0].path).toContain("/enterprises/" + ENTERPRISE + "/workspaces/" + WORKSPACE);
      const elsewhere = await t.call("get_diagram", { source: "branch", workspace_id: other, branch: "main", path: ".infracodebase/t.json" });
      expect(elsewhere.isError, JSON.stringify(elsewhere.content)).toBeFalsy();
      const read = t.calls.at(-1)!.path;
      expect(read).toContain("/enterprises/" + otherEnterprise + "/workspaces/" + other);
      expect(read).not.toContain(ENTERPRISE);
    } finally {
      await t.close();
    }
  });

  it("edit_diagram target branch without the commit or message refuses before calling the instance", async () => {
    linked();
    const t = await connect(() => ({}));
    try {
      const refused = await t.call("edit_diagram", { target: "branch", branch: "main", path: ".infracodebase/t.json", diagram: draft, layout: "keep" });
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused.content)).toContain("Pass workspace_id, expected_sha and message");
      expect(t.calls).toHaveLength(0);
    } finally {
      await t.close();
    }
  });

  // A dropped workspace_id fell back to the folder's linked workspace, so a
  // save meant for a disposable repository committed to the linked one.
  it("edit_diagram target branch never takes the workspace from the folder's link", async () => {
    linked();
    const t = await connect(() => ({ branch: "diagram/test", commit_sha: sha, changed: true }));
    try {
      const refused = await t.call("edit_diagram", {
        target: "branch",
        branch: "main",
        new_branch: "diagram/test",
        path: ".infracodebase/test.json",
        expected_sha: sha,
        message: "Add the test diagram",
        diagram: draft,
        layout: "keep",
      });
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused.content)).toContain("Pass workspace_id to save to a branch. Nothing was saved.");
      expect(t.calls).toHaveLength(0);
    } finally {
      await t.close();
    }
  });

  // The operation underneath also takes slugs and lacks target and layout, so
  // its argument lists sent agents after fields the tool doesn't publish.
  it("edit_diagram reports an invalid diagram in its own terms", async () => {
    linked();
    const t = await connect(() => ({}));
    try {
      const refused = await t.call("edit_diagram", {
        target: "branch",
        workspace_id: WORKSPACE,
        branch: "main",
        path: ".infracodebase/test.json",
        expected_sha: sha,
        message: "Probe",
        diagram: {},
        layout: "keep",
      });
      expect(refused.isError).toBe(true);
      expect(t.calls).toHaveLength(0);
      const body = refused.structuredContent as { acted_on: Record<string, unknown>; data: { code: string; accepts: string[]; required: string[] } };
      expect(body.data.code).toBe("invalid_arguments");
      expect(body.data.accepts).toEqual(expect.arrayContaining(["target", "layout", "new_branch"]));
      expect(body.data.accepts).not.toContain("workspace_slug");
      expect(body.data.accepts).not.toContain("enterprise_slug");
      expect(body.data.required).toContain("workspace_id");
      expect(body.acted_on).not.toEqual({});
    } finally {
      await t.close();
    }
  });

  it("check_diagram render returns the image as an image, not as text", async () => {
    linked();
    const png = Buffer.alloc(60_000, 7).toString("base64");
    const t = await connect(() => ({ mime_type: "image/png", data: png }));
    try {
      const rendered = await t.call("check_diagram", { action: "render", diagram: draft });
      expect(rendered.isError, JSON.stringify(rendered.content).slice(0, 400)).toBeFalsy();
      const image = rendered.content.find((p) => p.type === "image") as { data?: string; mimeType?: string } | undefined;
      expect(image).toMatchObject({ mimeType: "image/png", data: png });
      const text = rendered.content.filter((p) => p.type === "text").map((p) => p.text).join("");
      expect(text).not.toContain(png.slice(0, 200));
      expect(text.length).toBeLessThan(5_000);
      // Nor in the structured result, which clients also count.
      expect(JSON.stringify(rendered.structuredContent)).not.toContain(png.slice(0, 200));
    } finally {
      await t.close();
    }
  });

  it("search_operations finds get_diagram, and read_operation says how to call it", async () => {
    linked();
    const t = await connect(() => ({}));
    try {
      const found = await t.call("search_operations", { query: "get_diagram" });
      const rows = (found.structuredContent?.data as { data: { tool?: string; toolset?: string }[] }).data;
      expect(rows[0]).toMatchObject({ tool: "get_diagram", toolset: "diagrams" });
      const routed = await t.call("read_operation", { tool: "get_diagram", arguments: { path: "x.json" } });
      expect(routed.isError).toBe(true);
      expect(JSON.stringify(routed.content)).toContain("get_diagram is loaded: call it directly.");
      expect(t.calls).toHaveLength(0);
    } finally {
      await t.close();
    }
  });
});

describe("without a linked session", () => {
  it("names every missing ID at once", async () => {
    const t = await connect(() => ({}));
    try {
      const read = await t.call("get_diagram", { source: "branch", branch: "main", path: ".infracodebase/a.json" });
      expect(read.isError).toBe(true);
      expect(JSON.stringify(read.content)).toContain("Pass enterprise_id and workspace_id");
      expect(t.calls).toHaveLength(0);
    } finally {
      await t.close();
    }
  });
});

describe("edit_enterprise_properties", () => {
  it("reports a preview as proposed, since it changes nothing, and a commit as applied", async () => {
    const t = await connect(() => ({ previewToken: "tok", workspaces: [], changes: [] }));
    try {
      await t.call("enable_toolsets", { toolsets: ["workspace_admin"] });
      const operation = { action: "create", property: { name: "flag", type: "boolean", required: false } };
      const preview = await t.call("edit_enterprise_properties", { enterprise_id: ENTERPRISE, mode: "preview", operation });
      expect(preview.isError, JSON.stringify(preview.content)).toBeFalsy();
      expect(preview.structuredContent).toMatchObject({ outcome: "proposed" });
      const commit = await t.call("edit_enterprise_properties", {
        enterprise_id: ENTERPRISE,
        mode: "commit",
        previewToken: "tok",
        operation,
      });
      expect(commit.structuredContent).toMatchObject({ outcome: "applied" });
      expect(t.calls.map((c) => c.body?.mode)).toEqual(["preview", "commit"]);
    } finally {
      await t.close();
    }
  });
});

// view available has no slug filter. The slug was dropped, and every optional
// workflow came back looking like the one asked for.
describe("a hand-written tool whose toolset isn't loaded", () => {
  it("is reached by loading its toolset, and search says how", async () => {
    const t = await connect(() => ({}), [], snapshot, []);
    try {
      const read = await t.call("read_operation", { tool: "get_diagram", arguments: {} });
      expect(read.isError).toBe(true);
      expect(JSON.stringify(read.content)).toContain('enable_toolsets with toolsets [\\"diagrams\\"]');
      const found = await t.call("search_operations", { query: "get_diagram" });
      expect(JSON.stringify(found.structuredContent)).toContain('"load_with"');
      expect(t.calls).toHaveLength(0);
    } finally {
      await t.close();
    }
  });
});

describe("list_workflows with a slug", () => {
  const linkedSession = () =>
    rememberContext({ enterprise: { id: ENTERPRISE, name: "Acme" }, workspace: { id: WORKSPACE, name: "app-service" } });
  const list = (manifest?: unknown) => connect(() => ({ data: [] }), [], manifest);

  it("refuses it on view available before any request, and says how to filter", async () => {
    linkedSession();
    const t = await list();
    try {
      const refused = await t.call("list_workflows", { view: "available", workspace_id: WORKSPACE, slug: "deploy" });
      expect(refused.isError).toBe(true);
      expect(t.calls).toHaveLength(0);
      expect(refused.structuredContent).toMatchObject({
        data: { code: "invalid_arguments", refused: ["slug"] },
        next: [{ tool: "list_workflows", arguments: expect.not.objectContaining({ slug: expect.anything() }) }],
      });
      // The retry keeps the rest of the call.
      expect((refused.structuredContent!.next as { arguments: Record<string, unknown> }[])[0].arguments).toMatchObject({ view: "available", workspace_id: WORKSPACE });
      expect(String(refused.structuredContent!.summary)).toContain("view definitions");
    } finally {
      await t.close();
    }
  });

  it("still lists available workflows without one", async () => {
    linkedSession();
    const t = await list();
    try {
      const listed = await t.call("list_workflows", { view: "available", workspace_id: WORKSPACE });
      expect(listed.isError, JSON.stringify(listed.content)).toBeFalsy();
      expect(t.calls).toHaveLength(1);
      expect(t.calls[0].path).toMatch(new RegExp(`^/enterprises/${ENTERPRISE}/workspaces/${WORKSPACE}/workflows`));
      expect(t.calls[0].path).not.toContain("slug=");
    } finally {
      await t.close();
    }
  });

  it.each(["runnable", "definitions"])("still filters view %s by it", async (view) => {
    linkedSession();
    const t = await list();
    try {
      const listed = await t.call("list_workflows", { view, workspace_id: WORKSPACE, enterprise_id: ENTERPRISE, slug: "deploy" });
      expect(listed.isError, JSON.stringify(listed.content)).toBeFalsy();
      expect(t.calls).toHaveLength(1);
      expect(t.calls[0].path).toContain("slug=deploy");
    } finally {
      await t.close();
    }
  });

  it("behaves as before against an instance whose manifest predates the refusal", async () => {
    linkedSession();
    const older = structuredClone(snapshot) as { grouped_tools: { routes: { refuses?: unknown }[] }[] };
    for (const tool of older.grouped_tools) for (const route of tool.routes) delete route.refuses;
    const t = await list(older);
    try {
      const listed = await t.call("list_workflows", { view: "available", workspace_id: WORKSPACE, slug: "deploy" });
      expect(listed.isError, JSON.stringify(listed.content)).toBeFalsy();
      expect(t.calls).toHaveLength(1);
      expect(t.calls[0].path).not.toContain("slug=");
    } finally {
      await t.close();
    }
  });
});
