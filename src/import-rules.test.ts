import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import type { GroupedContext, GroupedTool } from "./grouped.js";
import { importRulesTool, runImportRules } from "./import-rules.js";

const status = {
  field: "status",
  map: { queued: "running", running: "running", waiting: "waiting", succeeded: "succeeded", failed: "failed", cancelled: "cancelled" },
};
const getRuleImport: GroupedTool = {
  name: "get_rule_import",
  title: "Read an import",
  toolset: "ruleset_authoring",
  description: "",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  selectors: { scope: { personal: "", enterprise: "", workspace: "" } },
  includes: { drafts: "" },
  wait: true,
  inputSchema: {},
  outputSchema: {},
  routes: [
    {
      select: { scope: "enterprise" },
      operation_id: "enterprise.imports.get",
      args: { enterprise_id: "$input.enterprise_id", run_id: "$input.run_id", wait: "$input.wait" },
      ids: { session_id: "session_id", run_id: "id" },
      state: status,
    },
    {
      select: { scope: "enterprise" },
      include: "drafts",
      operation_id: "enterprise.import_drafts.get",
      args: { enterprise_id: "$input.enterprise_id", session_id: "$result.session_id" },
      ids: {},
    },
  ],
  next: [],
  examples: [],
};

function context(responses: Record<string, unknown[]>) {
  const calls: { id: string; args: Record<string, unknown> }[] = [];
  const ctx: GroupedContext = {
    invoke: async (id, args) => {
      calls.push({ id, args });
      const queue = responses[id];
      if (!queue?.length) throw new Error("unexpected call " + id);
      const next = queue.length > 1 ? queue.shift() : queue[0];
      return { status: 200, data: next as Record<string, unknown>, etag: null };
    },
    operation: (id) => ({
      inputSchema: {},
      waitArg: id.endsWith("imports.get"),
      idempotencyArg: /start|submit|discard|cancel/.test(id) ? "request_id" : undefined,
    }),
    directory: new Map(),
  };
  return { ctx, calls };
}

const tool = importRulesTool();
const enterprise_id = "01902df9-e8d1-47bb-b83b-f8da70abe001";
const noRoots = async () => [];

describe("import_rules", () => {
  it("starts a chat import, waits for the run, and returns its drafts in one call", async () => {
    const { ctx, calls } = context({
      "enterprise.imports.chat.start": [{ id: "run-1", session_id: "s-1", status: "queued" }],
      "enterprise.imports.get": [
        { id: "run-1", session_id: "s-1", status: "running" },
        { id: "run-1", session_id: "s-1", status: "succeeded" },
      ],
      "enterprise.import_drafts.get": [{ id: "s-1", etag: "d-1", data: [{ title: "Encrypt storage" }] }],
    });
    const result = await runImportRules(tool, getRuleImport, { enterprise_id, message: "Encrypt everything.", wait: 60 }, ctx, noRoots);

    expect(calls.map((c) => c.id)).toEqual([
      "enterprise.imports.chat.start",
      "enterprise.imports.get",
      "enterprise.imports.get",
      "enterprise.import_drafts.get",
    ]);
    expect(calls[0].args).toMatchObject({ enterprise_id, message: "Encrypt everything." });
    expect(calls[0].args.request_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.structuredContent).toMatchObject({
      outcome: "applied",
      state: "succeeded",
      ids: { run_id: "run-1", session_id: "s-1" },
      data: { drafts: { etag: "d-1" } },
    });
    expect(String(result.structuredContent.summary)).toMatch(/^Started import run run-1\./);
  });

  it("returns at once with wait 0", async () => {
    const { ctx, calls } = context({ "enterprise.imports.chat.start": [{ id: "run-1", session_id: "s-1", status: "queued" }] });
    const result = await runImportRules(tool, getRuleImport, { enterprise_id, message: "x", wait: 0 }, ctx, noRoots);
    expect(calls).toHaveLength(1);
    expect(result.structuredContent.state).toBe("running");
  });

  it("previews a workbook from the repository before importing it, and imports only with the token", async () => {
    const dir = await mkdtemp(join(tmpdir(), "import-rules-"));
    await mkdir(join(dir, "policies"));
    await writeFile(join(dir, "policies", "controls.xlsx"), Buffer.from("PK\u0003\u0004workbook"));
    const roots = async () => [pathToFileURL(dir).href];
    const { ctx, calls } = context({
      "enterprise.imports.workbook.preview": [{ token: "t-1", changes: [] }],
      "enterprise.imports.workbook.start": [{ id: "run-2", session_id: "s-2", status: "succeeded" }],
      "enterprise.imports.get": [{ id: "run-2", session_id: "s-2", status: "succeeded" }],
      "enterprise.import_drafts.get": [{ id: "s-2", etag: "d-2", data: [] }],
    });

    const preview = await runImportRules(tool, getRuleImport, { enterprise_id, source: "workbook", path: "policies/controls.xlsx" }, ctx, roots);
    expect(calls[0].id).toBe("enterprise.imports.workbook.preview");
    expect(calls[0].args.file).toBe(Buffer.from("PK\u0003\u0004workbook").toString("base64"));
    expect(preview.structuredContent.outcome).toBe("proposed");

    await runImportRules(tool, getRuleImport, { enterprise_id, source: "workbook", path: "policies/controls.xlsx", token: "t-1" }, ctx, roots);
    expect(calls[1]).toMatchObject({ id: "enterprise.imports.workbook.start", args: { token: "t-1" } });
  });

  it("refuses a workbook outside the client's repository", async () => {
    const dir = await mkdtemp(join(tmpdir(), "import-rules-"));
    const roots = async () => [pathToFileURL(dir).href];
    const { ctx, calls } = context({});
    await expect(
      runImportRules(tool, getRuleImport, { enterprise_id, source: "workbook", path: "../outside.xlsx" }, ctx, roots),
    ).rejects.toThrow(/No file|inside the repository/);
    expect(calls).toEqual([]);
  });

  it("submits drafts with their etag, as a review for shared rules", async () => {
    const { ctx, calls } = context({ "enterprise.import_drafts.submit": [{ id: "s-1", action: "submitted", count: 3, review_ids: ["r-1"] }] });
    const result = await runImportRules(tool, getRuleImport, { enterprise_id, action: "submit", session_id: "s-1", etag: "d-1" }, ctx, noRoots);
    expect(calls[0].args).toMatchObject({ session_id: "s-1", etag: "d-1" });
    expect(result.structuredContent).toMatchObject({ outcome: "proposed" });
    expect(result.structuredContent.next).toEqual([
      { person: "ruleset approver", action: "decide the review", when: "an approver decides each review" },
    ]);
  });
});
