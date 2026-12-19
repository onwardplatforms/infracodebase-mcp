/**
 * import_rules (spec 3.8, 6.2): import rules from a chat prompt or an XLSX
 * workbook, wait for the drafts, then submit or discard them, or cancel a run.
 *
 * It is hand-written for two reasons. A workbook is a local file, read from the
 * client's workspace roots and sent as base64. And starting an import waits for
 * the run by default, so one call returns the drafts to show the person. Each
 * step is still one public operation, run through the grouped executor, so it
 * gets scope inference, request IDs, the result layout and errors that teach.
 */
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { executeGrouped, inferScope, type GroupedContext, type GroupedTool, type LayoutResult } from "./grouped.js";

type Args = Record<string, unknown>;
const scopes = ["personal", "enterprise", "workspace"] as const;
type Scope = (typeof scopes)[number];

const status = {
  field: "status",
  map: { queued: "running", running: "running", waiting: "waiting", succeeded: "succeeded", failed: "failed", cancelled: "cancelled" },
};
const tenant = (scope: Scope) => ({
  ...(scope !== "personal" && { enterprise_id: "$input.enterprise_id" }),
  ...(scope === "workspace" && { workspace_id: "$input.workspace_id" }),
});
const runIds = { run_id: "id", session_id: "session_id" };

type Route = GroupedTool["routes"][number];
const routes: Route[] = scopes.flatMap((scope): Route[] => [
  {
    select: { scope, source: "chat", action: "start" },
    operation_id: scope + ".imports.chat.start",
    args: { ...tenant(scope), message: "$input.message", files: "$input.files", session_id: "$input.session_id" },
    ids: runIds,
    state: status,
    outcome: "applied",
    summary: "Started import run {data.id}.",
  },
  ...(scope === "personal"
    ? []
    : ([
        {
          select: { scope, source: "workbook", action: "preview" },
          operation_id: scope + ".imports.workbook.preview",
          args: { ...tenant(scope), file: "$input.file", copies: "$input.copies" },
          ids: {},
          outcome: "proposed",
          summary: "Preview only, nothing imported. Show the person the changes, then call import_rules again with token.",
        },
        {
          select: { scope, source: "workbook", action: "start" },
          requires: ["token"],
          operation_id: scope + ".imports.workbook.start",
          args: { ...tenant(scope), file: "$input.file", copies: "$input.copies", token: "$input.token" },
          ids: runIds,
          state: status,
          outcome: "applied",
          summary: "Started workbook import run {data.id}.",
        },
      ] satisfies Route[])),
  {
    select: { scope, action: "submit" },
    operation_id: scope + ".import_drafts.submit",
    args: { ...tenant(scope), session_id: "$input.session_id", etag: "$input.etag" },
    ids: { session_id: "id" },
    // Personal rulesets publish; shared ones open a review per ruleset.
    outcome: scope === "personal" ? "applied" : "proposed",
    summary:
      scope === "personal"
        ? "Submitted {data.count} drafts and published them."
        : "Submitted {data.count} drafts for review. Nothing is live until an approver decides.",
  },
  {
    select: { scope, action: "discard" },
    operation_id: scope + ".import_drafts.discard",
    args: { ...tenant(scope), session_id: "$input.session_id", etag: "$input.etag" },
    ids: { session_id: "id" },
    outcome: "applied",
    summary: "Discarded {data.count} drafts.",
  },
  {
    select: { scope, action: "cancel" },
    operation_id: scope + ".imports.cancel",
    args: { ...tenant(scope), run_id: "$input.run_id" },
    ids: { run_id: "id" },
    state: status,
    outcome: "applied",
    summary: "Cancelled import run {data.id}.",
  },
]);

const description =
  "Use to turn a description, a policy document or a spreadsheet into rules. source chat (the default) sends message and optional files (name and text content) to the importer; pass session_id to answer a question it asked. source workbook imports an XLSX: pass path (a file in the repository open in your client) and call once to preview, then again with the preview's token. Starting waits for the drafts (wait, default 300 seconds, 0 to return at once) and returns them. Show the person the drafts, then action submit with session_id and the drafts' etag, or discard. Submitting shared rules opens a review; personal rules publish. action cancel stops a run. scope is inferred from the IDs you pass.";

export function importRulesTool(): GroupedTool {
  const properties: Record<string, unknown> = {
    scope: { type: "string", enum: [...scopes], description: "Whose rules: personal, enterprise or workspace. Inferred from the IDs when left out." },
    source: { type: "string", enum: ["chat", "workbook"], default: "chat" },
    action: { type: "string", enum: ["start", "preview", "submit", "discard", "cancel"], default: "start" },
    enterprise_id: { type: "string" },
    workspace_id: { type: "string" },
    message: { type: "string", description: "With source chat: what to import, or the answer to the importer's question." },
    files: {
      type: "array",
      maxItems: 100,
      items: { type: "object", properties: { name: { type: "string" }, content: { type: "string" } }, required: ["name", "content"] },
      description: "With source chat: text documents to import from.",
    },
    path: { type: "string", description: "With source workbook: the .xlsx file, relative to the repository open in your client." },
    root_uri: { type: "string", description: "Select a repository when the client has several workspace roots." },
    copies: { type: "integer", minimum: 1, description: "With source workbook: as the preview reported." },
    token: { type: "string", description: "With source workbook: the token the preview returned." },
    session_id: { type: "string", description: "The import session: to answer the importer, or to submit or discard its drafts." },
    etag: { type: "string", description: "With submit or discard: the drafts' etag, so drafts changed since you showed them are not submitted unseen." },
    run_id: { type: "string", description: "With cancel: the run to stop." },
    wait: { type: "integer", minimum: 0, maximum: 600, default: 300, description: "Seconds to wait for the drafts after starting." },
  };
  return {
    name: "import_rules",
    title: "Import rules from a chat or workbook",
    toolset: "ruleset_authoring",
    description,
    annotations: { title: "Import rules from a chat or workbook", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    selectors: {
      scope: { personal: "Your own rules.", enterprise: "The enterprise's rules.", workspace: "A workspace's rules." },
      source: { chat: "A prompt and text files.", workbook: "An XLSX workbook." },
      action: { start: "Start an import.", preview: "Preview a workbook.", submit: "Submit drafts.", discard: "Discard drafts.", cancel: "Stop a run." },
    },
    defaults: { source: "chat", action: "start" },
    inputSchema: { type: "object", properties },
    outputSchema: {},
    routes,
    next: [
      {
        when: { outcome: "proposed", select: { action: "preview" } },
        why: "to import the workbook once the person has seen the preview",
        call: {
          tool: "import_rules",
          arguments: { scope: "$input.scope", source: "workbook", path: "$input.path", token: "$data.token", workspace_id: "$input.workspace_id", enterprise_id: "$input.enterprise_id" },
        },
      },
      {
        when: { select: { action: "submit" }, outcome: "proposed" },
        why: "an approver decides each review",
        person: { role: "ruleset approver", action: "decide the review" },
      },
    ],
    examples: [
      { scope: "enterprise", enterprise_id: "01902df9-e8d1-47bb-b83b-f8da70abe001", message: "Every storage account must be encrypted." },
      { scope: "enterprise", enterprise_id: "01902df9-e8d1-47bb-b83b-f8da70abe001", source: "workbook", path: "policies/controls.xlsx" },
    ],
  };
}

/** Read a workbook from the client's roots, refusing anything outside them. */
async function readWorkbook(path: string, roots: string[], rootUri?: string) {
  const fileRoots = roots.filter((uri) => uri.startsWith("file:"));
  const directories = fileRoots.length ? fileRoots.map((uri) => fileURLToPath(uri)) : [process.cwd()];
  const candidates = rootUri ? fileRoots.filter((uri) => uri === rootUri).map((uri) => fileURLToPath(uri)) : directories;
  if (!candidates.length) throw new Error("Pass root_uri: one of the client's workspace roots.");
  if (!/\.xlsx$/i.test(path)) throw new Error("path must name an .xlsx workbook.");
  for (const root of candidates) {
    const base = await realpath(root);
    const full = resolve(base, path);
    let real: string;
    try {
      real = await realpath(full);
    } catch {
      continue;
    }
    const inside = relative(base, real);
    if (inside.startsWith("..") || isAbsolute(inside)) throw new Error("path must be inside the repository open in your client.");
    if ((await stat(real)).size > 5 * 1024 * 1024) throw new Error("The workbook is over 5 MB. Split it, or import it in the product.");
    return (await readFile(real)).toString("base64");
  }
  throw new Error("No file at " + path + " in the client's workspace roots.");
}

export async function runImportRules(
  tool: GroupedTool,
  getRuleImport: GroupedTool | undefined,
  raw: Args,
  ctx: GroupedContext,
  roots: () => Promise<string[]>,
): Promise<LayoutResult> {
  const args: Args = inferScope(tool, { ...raw });
  args.source ??= "chat";
  args.action ??= "start";
  if (args.source === "workbook" && ["start", "preview"].includes(String(args.action))) {
    if (typeof args.path !== "string") throw new Error("With source workbook, pass path: the .xlsx file in your repository.");
    args.file = await readWorkbook(args.path, await roots(), args.root_uri as string | undefined);
    // A workbook import starts only from a preview the person has seen.
    if (args.action === "start" && !args.token) args.action = "preview";
  }
  const wait = typeof args.wait === "number" ? args.wait : 300;
  delete args.wait;
  const started = await executeGrouped(tool, args, ctx);
  const out = started.structuredContent as Args & { ids?: Args; state?: string };
  if (started.isError || args.action !== "start" || wait === 0 || !getRuleImport || out.state !== "running") return started;

  // Wait for the drafts through the import read, which polls with progress.
  const read = await executeGrouped(
    getRuleImport,
    {
      scope: args.scope,
      enterprise_id: args.enterprise_id,
      workspace_id: args.workspace_id,
      run_id: out.ids?.run_id,
      wait,
      include: ["drafts"],
    },
    ctx,
  );
  const after = read.structuredContent as Args;
  const result = {
    ...after,
    outcome: out.outcome,
    summary: String(out.summary) + " " + String(after.summary),
    ids: { ...out.ids, ...(after.ids as Args) },
    request_id: out.request_id,
  };
  return {
    ...(read.isError && { isError: true }),
    structuredContent: result,
    content: [{ type: "text", text: result.summary + "\n" + JSON.stringify(result) }],
  };
}
