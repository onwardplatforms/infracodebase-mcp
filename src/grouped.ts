/**
 * Grouped tools (docs/mcp-tool-consolidation-spec.md in the app repository).
 *
 * The instance's manifest declares each grouped tool: its selectors, the
 * operation each selector picks, the parts a read can include, the result's
 * identifiers and state, and a table of next steps. This module runs one call:
 * it infers scope, picks the route, calls the operation (and any includes),
 * waits when asked, and returns the same result layout for every tool (4.6).
 */
import { z } from "zod";
import { createHash, randomUUID } from "node:crypto";
import { ApiError } from "./client.js";
import { session } from "./session-context.js";
import { noteFilledIn } from "./sign-in.js";

type Args = Record<string, unknown>;
type Json = Record<string, unknown>;

const selectorNames = ["scope", "action", "view", "kind", "decision", "source", "target", "format"] as const;
type SelectorName = (typeof selectorNames)[number];
type ArgSource = string | { const: unknown };
type RunState = "running" | "waiting" | "succeeded" | "failed" | "cancelled";
type Outcome = "applied" | "proposed" | "queued" | "refused";

const route = z.object({
  select: z.record(z.string(), z.string()).optional(),
  requires: z.array(z.string()).optional(),
  refuses: z.record(z.string(), z.string()).optional(),
  include: z.string().optional(),
  operation_id: z.string(),
  args: z.record(z.string(), z.union([z.string(), z.object({ const: z.unknown() })])),
  ids: z.record(z.string(), z.string()),
  state: z.object({ field: z.string(), map: z.record(z.string(), z.string()) }).optional(),
  outcome: z
    .union([
      z.string(),
      z.object({ field: z.string(), map: z.record(z.string(), z.string()), otherwise: z.string() }),
    ])
    .optional(),
  summary: z.string().optional(),
  web_url: z.string().optional(),
  row_id: z.string().optional(),
  poll: z.object({ operation_id: z.string(), args: z.record(z.string(), z.unknown()) }).optional(),
});
type Route = z.infer<typeof route>;

const condition = z.object({
  select: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
  state: z.union([z.string(), z.array(z.string())]).optional(),
  outcome: z.union([z.string(), z.array(z.string())]).optional(),
  field: z
    .object({
      path: z.string(),
      equals: z.unknown().optional(),
      exists: z.boolean().optional(),
      gt: z.number().optional(),
    })
    .optional(),
});
const nextEntry = z.object({
  when: condition.optional(),
  why: z.string(),
  call: z.object({ tool: z.string(), arguments: z.record(z.string(), z.unknown()) }).optional(),
  person: z.object({ role: z.string(), action: z.string() }).optional(),
});
type NextEntry = z.infer<typeof nextEntry>;

export const groupedToolSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_]*$/),
  title: z.string(),
  toolset: z.string(),
  description: z.string(),
  annotations: z.object({
    title: z.string().optional(),
    readOnlyHint: z.boolean(),
    destructiveHint: z.boolean(),
    idempotentHint: z.boolean(),
    openWorldHint: z.boolean(),
  }),
  selectors: z.record(z.string(), z.record(z.string(), z.string())),
  includes: z.record(z.string(), z.string()).optional(),
  defaults: z.record(z.string(), z.unknown()).optional(),
  wait: z.boolean().optional(),
  inputSchema: z.record(z.string(), z.unknown()),
  outputSchema: z.record(z.string(), z.unknown()),
  routes: z.array(route),
  next: z.array(nextEntry),
  examples: z.array(z.record(z.string(), z.unknown())),
});
export type GroupedTool = z.infer<typeof groupedToolSchema>;

/** What a raw operation call returns. Errors throw ApiError. */
export type RawResult = {
  status: number;
  data: Json | undefined;
  etag: string | null;
  requestId?: string;
  pageReduced?: boolean;
};
export type OperationInvoker = (
  operationId: string,
  args: Args,
  options?: { signal?: AbortSignal },
) => Promise<RawResult>;
export type OperationInfo = {
  inputSchema: { properties?: Record<string, unknown>; required?: string[] };
  idempotencyArg?: string;
  waitArg?: boolean;
  /** The arguments the operation's URL is built from. */
  pathArgs?: string[];
};
export type Progress = (progress: number, total: number, message: string) => Promise<void>;
/** Asks the person to confirm in their own client (spec 3.6): accept, an
 * explicit decline, or unsupported when no one answered or the client can't ask. */
export type Confirm = (message: string) => Promise<"accept" | "decline" | "unsupported">;

/** A name-based UUID (RFC 9562 version 5 layout) for a request ID, so a retry
 * with the same request ID sends the same UUID. */
export function uuidFor(requestId: string) {
  const hex = createHash("sha1").update("infracodebase-client-id:" + requestId).digest("hex").slice(0, 32).split("");
  hex[12] = "5";
  hex[16] = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  const h = hex.join("");
  return h.slice(0, 8) + "-" + h.slice(8, 12) + "-" + h.slice(12, 16) + "-" + h.slice(16, 20) + "-" + h.slice(20);
}

/** Some operations also take the client's own `client_id` UUID for the same
 * attempt (workflow runs, as 2.17.2's start_workflow sent it). Agents are
 * never asked for it: it follows the request ID, so retries stay one attempt. */
export function withClientId(
  schema: { properties?: Record<string, unknown>; required?: string[] } | undefined,
  args: Args,
  requestId: string | undefined,
) {
  if (!schema?.required?.includes("client_id") || args.client_id !== undefined) return args;
  return { ...args, client_id: requestId ? uuidFor(requestId) : randomUUID() };
}

/** Arguments that don't fit an operation: each field named in a sentence,
 * not the raw issue list, plus the fields it takes when the schema is known,
 * so the next call can be right. */
export function argumentsError(
  error: z.ZodError,
  schema?: { properties?: Record<string, unknown>; required?: string[] },
) {
  const message = error.issues
    .map((issue) => {
      const field = issue.path.join(".");
      if (issue.code === "unrecognized_keys") return "Not an argument of this operation: " + issue.keys.join(", ") + ".";
      return (field || "arguments") + ": " + issue.message + ".";
    })
    .join(" ");
  return {
    code: "invalid_arguments",
    message,
    ...(schema?.properties && {
      accepts: Object.keys(schema.properties),
      required: schema.required ?? [],
    }),
  };
}

/** What a person's answer to the confirmation prompt means. Submitting the
 * prompt is a yes: its one box starts ticked, and a person who is asked "make
 * this decision?" and submits has answered. Only an explicit no, declining
 * the prompt or unticking the box, is a refusal. A prompt dismissed with no answer, as a client that can't
 * show prompts (such as a headless run) reports it, is the same as a client
 * that can't ask: the change goes to a person as a proposal. */
export function confirmation(answer: { action: string; content?: Record<string, unknown> }) {
  if (answer.action === "accept") return answer.content?.confirm === false ? "decline" : "accept";
  return answer.action === "decline" ? "decline" : "unsupported";
}

// Paths: "a.b.0.c".
export function readPath(value: unknown, path: string): unknown {
  let current = value;
  for (const key of path.split(".")) {
    if (current === null || current === undefined) return undefined;
    current = (current as Json)[key];
  }
  return current;
}

function selectorValue(tool: GroupedTool, input: Args, name: string) {
  return (input[name] as string | undefined) ?? (tool.defaults?.[name] as string | undefined);
}

/** The primary route for an input: every selector it names matches, every
 * field it requires is present, and the most specific such route wins. */
export function matchRoute(tool: GroupedTool, input: Args) {
  const candidates = tool.routes.filter(
    (r) =>
      !r.include &&
      Object.entries(r.select ?? {}).every(([name, value]) => selectorValue(tool, input, name) === value) &&
      (r.requires ?? []).every((field) => input[field] !== undefined),
  );
  const weight = (r: Route) => Object.keys(r.select ?? {}).length + (r.requires?.length ?? 0);
  const best = Math.max(-1, ...candidates.map(weight));
  const top = candidates.filter((r) => weight(r) === best);
  // Routes that reach the same operation in different ways are one choice.
  return new Set(top.map((r) => r.operation_id)).size === 1 ? top.slice(0, 1) : top;
}

/** Spec 3.3: workspace_id implies workspace scope, enterprise_id alone
 * enterprise scope; personal is never inferred. IDs the agent leaves out come
 * from the repository get_workspace_context resolved. */
export function inferScope(tool: GroupedTool, input: Args): Args {
  const args = { ...input };
  const scopes = tool.selectors.scope;
  const has = (field: string) => args[field] !== undefined || args[field.replace("_id", "_slug")] !== undefined;
  if (scopes && args.scope === undefined && tool.defaults?.scope === undefined) {
    if (has("workspace_id") && "workspace" in scopes) args.scope = "workspace";
    else if (has("enterprise_id") && "enterprise" in scopes) args.scope = "enterprise";
    else if (session.workspace && "workspace" in scopes) args.scope = "workspace";
    else if (session.enterprise && "enterprise" in scopes) args.scope = "enterprise";
  }
  const accepts = (field: string) =>
    (tool.inputSchema.properties as Json | undefined)?.[field] !== undefined;
  if (args.scope !== "personal") {
    if (!has("workspace_id") && session.workspace && accepts("workspace_id") && args.scope !== "enterprise") {
      args.workspace_id = session.workspace.id;
      noteFilledIn();
    }
    if (!has("enterprise_id") && session.enterprise && accepts("enterprise_id")) {
      args.enterprise_id = session.enterprise.id;
      noteFilledIn();
    }
  }
  return args;
}

function selectorHelp(tool: GroupedTool, input: Args, candidates: Route[]) {
  const lines: string[] = [];
  for (const [name, values] of Object.entries(tool.selectors)) {
    const chosen = selectorValue(tool, input, name);
    if (chosen !== undefined && !(chosen in values))
      lines.push(name + " " + JSON.stringify(chosen) + " does not exist.");
    lines.push(
      name + " is one of: " + Object.entries(values).map(([v, line]) => v + " (" + line + ")").join("; "),
    );
  }
  const required = new Set(candidates.flatMap((r) => r.requires ?? []));
  const missing = [...required].filter((field) => input[field] === undefined);
  if (missing.length) lines.push("Missing: " + missing.join(", ") + ".");
  const example = tool.examples.find((ex) =>
    Object.keys(tool.selectors).every(
      (name) => input[name] === undefined || ex[name] === input[name] || (ex[name] === undefined && tool.defaults?.[name] === input[name]),
    ),
  );
  return { lines, example: example ?? tool.examples[0] };
}

function resolveArgs(r: Route | { args: Record<string, unknown> }, input: Args, result?: unknown) {
  const out: Args = {};
  for (const [arg, source] of Object.entries(r.args)) {
    if (source && typeof source === "object" && "const" in (source as Json)) out[arg] = (source as Json).const;
    else if (typeof source === "string" && source.startsWith("$input.")) {
      const value = input[source.slice(7)];
      if (value !== undefined) out[arg] = value;
    } else if (typeof source === "string" && source.startsWith("$result.")) {
      const value = readPath(result, source.slice(8));
      if (value !== undefined) out[arg] = value;
    }
  }
  return out;
}

function stateOf(r: Route, data: unknown): RunState | undefined {
  if (!r.state) return undefined;
  const raw = readPath(data, r.state.field);
  return typeof raw === "string" ? (r.state.map[raw] as RunState | undefined) : undefined;
}

function outcomeOf(r: Route, data: unknown, status: number, input: Args = {}): Outcome | undefined {
  if (!r.outcome) return undefined;
  if (typeof r.outcome === "string") return known(r.outcome);
  // "$input.mode" reads what the call asked for (a preview changes nothing);
  // any other field is read from the result.
  const field = r.outcome.field;
  const raw = field.startsWith("$input.") ? input[field.slice(7)] : readPath(data, field);
  return known((typeof raw === "string" && r.outcome.map[raw]) || r.outcome.otherwise);
}

const outcomes: readonly Outcome[] = ["applied", "proposed", "queued", "refused"];
/** An outcome this package knows, or none: a value from a newer manifest is never passed on as if it were one. */
function known(value: unknown): Outcome | undefined {
  return outcomes.includes(value as Outcome) ? (value as Outcome) : undefined;
}

function fill(template: string, data: unknown, input: Args) {
  return template.replace(/\{(data|input)\.([\w.]+)\}/g, (_, root: string, path: string) => {
    const value = readPath(root === "data" ? data : input, path);
    return value === undefined || value === null ? "?" : String(value);
  });
}

function matches(when: z.infer<typeof condition> | undefined, ctx: {
  tool: GroupedTool;
  input: Args;
  data: unknown;
  state?: RunState;
  outcome?: Outcome;
}) {
  if (!when) return true;
  const any = (expected: string | string[], actual: unknown) =>
    (Array.isArray(expected) ? expected : [expected]).includes(actual as string);
  if (when.select)
    for (const [name, expected] of Object.entries(when.select))
      if (!any(expected, selectorValue(ctx.tool, ctx.input, name))) return false;
  if (when.state && !any(when.state, ctx.state)) return false;
  if (when.outcome && !any(when.outcome, ctx.outcome)) return false;
  if (when.field) {
    const value = readPath(ctx.data, when.field.path);
    if (when.field.exists !== undefined && (value !== undefined && value !== null) !== when.field.exists)
      return false;
    if ("equals" in when.field && when.field.equals !== undefined && value !== when.field.equals) return false;
    if (when.field.gt !== undefined && !(typeof value === "number" && value > when.field.gt)) return false;
  }
  return true;
}

export type ToolDirectory = Map<string, { toolset: string; loaded: boolean }>;

/** Fill in a next table from a result (spec 4.2). Entries whose values can't
 * be filled are dropped rather than sent half-empty. */
export function computeNext(
  tool: GroupedTool,
  ctx: { input: Args; data: unknown; ids: Record<string, string>; state?: RunState; outcome?: Outcome; web_url?: string },
  directory: ToolDirectory,
) {
  const out: Json[] = [];
  for (const entry of tool.next) {
    if (!matches(entry.when, { tool, ...ctx })) continue;
    if (entry.person) {
      out.push({ person: entry.person.role, action: entry.person.action, when: entry.why, ...(ctx.web_url && { web_url: ctx.web_url }) });
      continue;
    }
    if (!entry.call) continue;
    const args: Args = {};
    let complete = true;
    for (const [key, value] of Object.entries(entry.call.arguments)) {
      let resolved: unknown = value;
      if (typeof value === "string" && value.startsWith("$ids.")) resolved = ctx.ids[value.slice(5)];
      else if (typeof value === "string" && value.startsWith("$input.")) resolved = ctx.input[value.slice(7)];
      else if (typeof value === "string" && value.startsWith("$data.")) resolved = readPath(ctx.data, value.slice(6));
      if (resolved === undefined || resolved === null) {
        if (typeof value === "string" && value.startsWith("$ids.")) complete = false;
        continue;
      }
      args[key] = resolved;
    }
    if (!complete) continue;
    for (const field of ["enterprise_id", "workspace_id"])
      if (ctx.ids[field] && args[field] === undefined && field !== "enterprise_id") args[field] = ctx.ids[field];
    const target = directory.get(entry.call.tool);
    out.push({
      tool: entry.call.tool,
      arguments: args,
      when: entry.why,
      ...(target && !target.loaded && { toolset: target.toolset }),
    });
  }
  return out;
}

const pageFields = (data: unknown) => {
  if (!data || typeof data !== "object") return undefined;
  const d = data as Json;
  const rows = Array.isArray(d.data) ? d.data : Array.isArray(d.modules) ? d.modules : undefined;
  if (!rows) return undefined;
  const total = typeof d.total_count === "number" ? d.total_count : undefined;
  return {
    returned: rows.length,
    ...(total !== undefined && { total }),
    ...(typeof d.next_cursor === "string" && d.next_cursor && { next_cursor: d.next_cursor }),
  };
};

function collectIds(r: Route, data: unknown, args: Args) {
  const ids: Record<string, string> = {};
  for (const field of ["enterprise_id", "workspace_id"]) if (typeof args[field] === "string") ids[field] = args[field] as string;
  for (const [name, path] of Object.entries(r.ids)) {
    const value = readPath(data, path);
    if (typeof value === "string" || typeof value === "number") ids[name] = String(value);
  }
  return ids;
}

export function actedOn(args: Args) {
  const acted: Json = {};
  const enterprise = session.enterprise?.id === args.enterprise_id ? session.enterprise : undefined;
  const workspace = session.workspace?.id === args.workspace_id ? session.workspace : undefined;
  if (args.enterprise_id || args.enterprise_slug)
    acted.enterprise = enterprise?.name ?? args.enterprise_slug ?? args.enterprise_id;
  if (args.workspace_id || args.workspace_slug)
    acted.workspace = workspace?.name ?? args.workspace_slug ?? args.workspace_id;
  if (args.scope === "personal") acted.scope = "personal";
  return acted;
}

export type GroupedContext = {
  invoke: OperationInvoker;
  operation: (id: string) => OperationInfo | undefined;
  directory: ToolDirectory;
  progress?: Progress;
  confirm?: Confirm;
  signal?: AbortSignal;
};

export type LayoutResult = {
  isError?: boolean;
  structuredContent: Json;
  content: ({ type: "text"; text: string } | { type: "image"; mimeType: string; data: string })[];
};

// Raster images only: an MCP client hands image parts to the model, which takes
// png, jpeg, gif and webp. An SVG stays in the result as data.
const imageTypes = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

function render(result: Json, isError = false): LayoutResult {
  // Spec 4.6, rule 1: the text carries the whole result, after its summary,
  // except a rendered raster image, which goes to the client as an image part:
  // as base64 in the text it is tens of thousands of characters the client can't
  // show or read.
  const data = result.data as Json | undefined;
  const image =
    !isError && data && typeof data.data === "string" && typeof data.mime_type === "string" && imageTypes.has(data.mime_type)
      ? { type: "image" as const, mimeType: data.mime_type, data: data.data }
      : undefined;
  // The image travels once, as the image part. A copy in the JSON (text or
  // structuredContent) pushes even a small diagram past a client's result limit.
  const shown = image ? { ...result, data: { ...data, data: "(the image follows)" } } : result;
  const text = JSON.stringify(shown);
  return {
    ...(isError && { isError: true }),
    structuredContent: shown,
    content: [{ type: "text", text: String(result.summary) + "\n" + text }, ...(image ? [image] : [])],
  };
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });

/** Run one grouped tool call. */
export async function executeGrouped(tool: GroupedTool, raw: Args, ctx: GroupedContext): Promise<LayoutResult> {
  let input = inferScope(tool, raw);
  let candidates = matchRoute(tool, input);
  if (raw.workspace_id === undefined && raw.workspace_slug === undefined && input.workspace_id !== undefined) {
    // The repository's workspace fills an operation that acts on a workspace. Where
    // workspace_id only narrows an enterprise-wide read, such as pending decisions,
    // leaving it out keeps the answer whole.
    const without = { ...input };
    delete without.workspace_id;
    const alternative = matchRoute(tool, without);
    const pathArgs = alternative.length === 1 ? ctx.operation(alternative[0].operation_id)?.pathArgs : undefined;
    if (pathArgs && !pathArgs.includes("workspace_id")) {
      input = without;
      candidates = alternative;
    }
  }
  if (candidates.length > 1) {
    // IDs filled in from the repository must not make a route eligible that the
    // agent's own arguments don't ask for: check_permissions with operations
    // alone is a check, even though the session supplies an enterprise_id.
    const given = (field: string) =>
      raw[field] !== undefined || raw[field.replace(/_id$/, "_slug")] !== undefined;
    const asked = candidates.filter((r) => (r.requires ?? []).every(given));
    if (asked.length === 1 || new Set(asked.map((r) => r.operation_id)).size === 1) candidates = asked.slice(0, 1);
  }
  if (candidates.length !== 1) {
    const help = selectorHelp(tool, input, tool.routes.filter((r) => !r.include));
    const summary =
      candidates.length > 1
        ? "Several actions of " + tool.name + " match. Name the one you mean."
        : tool.selectors.scope && input.scope === undefined
          ? "Say which scope " + tool.name + " acts on: pass scope, workspace_id or enterprise_id."
          : "No action of " + tool.name + " matches these arguments.";
    return render(
      {
        summary,
        ids: {},
        data: { code: "invalid_selector", message: summary, help: help.lines },
        next: [{ tool: tool.name, arguments: help.example, when: "a valid call, to adapt" }],
      },
      true,
    );
  }
  const primary = candidates[0];
  // A field this route can't apply is refused rather than dropped, so an
  // unfiltered list never reads as a filtered one. Only routes that opt in, and
  // only for what the agent passed: an ID the session filled in is never refused.
  const refused = Object.entries(primary.refuses ?? {}).filter(([field]) => raw[field] !== undefined);
  if (refused.length) {
    const summary = refused.map(([, why]) => why).join(" ") + " Nothing was requested.";
    const retry = Object.fromEntries(Object.entries(input).filter(([field]) => !(primary.refuses ?? {})[field]));
    return render(
      {
        summary,
        ids: {},
        data: { code: "invalid_arguments", message: summary, refused: refused.map(([field]) => field) },
        next: [{ tool: tool.name, arguments: retry, when: "the same call without " + refused.map(([field]) => field).join(" and ") }],
      },
      true,
    );
  }
  const info = ctx.operation(primary.operation_id);
  const args = resolveArgs(primary, input);
  let generated: string | undefined;
  if (info?.idempotencyArg && args[info.idempotencyArg] === undefined) {
    // Spec 3.3: a request ID makes a retry safe. Pass it back only to retry the same change.
    generated = randomUUID();
    args[info.idempotencyArg] = generated;
  }
  const requestId = (info?.idempotencyArg && (args[info.idempotencyArg] as string)) || undefined;
  Object.assign(args, withClientId(info?.inputSchema, args, requestId));
  const waitFor = tool.wait ? Math.min(600, Math.max(0, Number(input.wait ?? 0))) : 0;
  if (tool.wait) delete args.wait;
  if (waitFor && info?.waitArg) args.wait = Math.min(30, waitFor);

  let result: RawResult;
  try {
    result = await ctx.invoke(primary.operation_id, args, { signal: ctx.signal });
  } catch (error) {
    // A latest read whose only run is still going answers evaluation_in_progress
    // with that run's ID. Asked to wait, wait on that run.
    const running = waitFor && primary.poll ? runningEvaluation(error) : undefined;
    if (!running || !primary.poll) return errorResult(tool, input, primary, error, requestId);
    try {
      result = await ctx.invoke(
        primary.poll.operation_id,
        { ...args, ...resolveArgs(primary.poll, input, { id: running }) },
        { signal: ctx.signal },
      );
    } catch (pollError) {
      return errorResult(tool, input, primary, pollError, requestId);
    }
  }
  let data: unknown = result.data;
  let state = stateOf(primary, data);

  // Wait (spec 3.3): repeat the server's short wait until the state is not running.
  const warnings: string[] = [];
  if (waitFor && state === "running") {
    const started = Date.now();
    const deadline = started + waitFor * 1000;
    const pollOp = primary.poll?.operation_id ?? primary.operation_id;
    const pollInfo = ctx.operation(pollOp);
    let polls = 0;
    while (state === "running" && Date.now() < deadline && !ctx.signal?.aborted) {
      polls++;
      const remaining = Math.ceil((deadline - Date.now()) / 1000);
      await ctx.progress?.(Math.min(waitFor, Math.round((Date.now() - started) / 1000)), waitFor, "Still running");
      const pollArgs = primary.poll ? { ...args, ...resolveArgs(primary.poll, input, data) } : { ...args };
      if (pollInfo?.waitArg) pollArgs.wait = Math.min(30, remaining);
      else await sleep(Math.min(5000, remaining * 1000), ctx.signal);
      try {
        data = (await ctx.invoke(pollOp, pollArgs, { signal: ctx.signal })).data;
      } catch (error) {
        return errorResult(tool, input, primary, error, requestId);
      }
      state = stateOf(primary, data);
      if (polls > 200) break;
    }
    if (state === "running")
      warnings.push("Still running after " + waitFor + " seconds. Call again with the same arguments to keep waiting.");
  }

  // Includes (spec 3.3): each in parallel; a failed part doesn't fail the call.
  const wanted = new Set(
    (Array.isArray(input.include) ? input.include : (tool.defaults?.include as string[] | undefined) ?? []) as string[],
  );
  const parts: Json = {};
  const includeRoutes = tool.routes.filter(
    (r) =>
      r.include &&
      wanted.has(r.include) &&
      Object.entries(r.select ?? {}).every(([name, value]) => selectorValue(tool, input, name) === value),
  );
  await Promise.all(
    includeRoutes.map(async (r) => {
      try {
        const partArgs = resolveArgs(r, input, data);
        parts[r.include!] = (await ctx.invoke(r.operation_id, partArgs, { signal: ctx.signal })).data ?? null;
      } catch (error) {
        parts[r.include!] = { error: error instanceof ApiError ? (error.errorResponse ?? { message: error.message }) : { message: String(error) } };
      }
    }),
  );

  if (primary.row_id && data && typeof data === "object" && Array.isArray((data as Json).data))
    for (const row of (data as Json).data as Json[])
      if (row && typeof row === "object" && row.id !== undefined && row[primary.row_id] === undefined)
        row[primary.row_id] = row.id;
  const merged: Json =
    data && typeof data === "object" && !Array.isArray(data) ? { ...(data as Json) } : { value: data ?? null };
  if (result.etag && merged.etag === undefined) merged.etag = result.etag;
  for (const [key, value] of Object.entries(parts)) merged[key] = value;

  const isWrite = !tool.annotations.readOnlyHint;
  const outcome = isWrite ? outcomeOf(primary, data, result.status, input) ?? "applied" : undefined;
  const ids = collectIds(primary, data, args);
  const web_url = primary.web_url ? (readPath(data, primary.web_url) as string | undefined) : undefined;
  const next = computeNext(tool, { input, data: merged, ids, state, outcome, web_url }, ctx.directory);
  const page = pageFields(data);
  let summary = primary.summary
    ? fill(primary.summary, data, input)
    : (isWrite ? tool.title + ": " + (outcome ?? "applied") + "." : tool.title + ".");
  if (page?.total !== undefined && page.total > page.returned)
    summary += " Showing " + page.returned + " of " + page.total + "; follow next_cursor or narrow with a filter.";
  else if (page?.next_cursor) summary += " More results: pass next_cursor as cursor.";
  if (Array.isArray((data as Json | undefined)?.warnings))
    warnings.push(...((data as Json).warnings as unknown[]).filter((w): w is string => typeof w === "string"));
  if (result.pageReduced) warnings.push("The API reduced the page to fit the response budget. Follow next_cursor to continue.");
  return render({
    summary,
    ...(outcome && { outcome }),
    ...(state && { state }),
    ids,
    acted_on: actedOn(args),
    data: merged,
    next,
    ...(page && { page }),
    ...(web_url && { web_url }),
    ...(requestId && { request_id: requestId }),
    ...(warnings.length && { warnings }),
  });
}

/**
 * A write a person must confirm (spec 3.6, 4.6). Only a refusal that carries a
 * proposal_id saved something for a person to confirm: that one is "proposed".
 * Any other refusal saved nothing. When it carries an action_path, that is where
 * a person makes the decision themselves; otherwise an admin can let agents
 * decide this kind of change. Used by grouped tools and by call_operation.
 */
export function approvalResult(error: unknown, input: Args, requestId?: string): LayoutResult | undefined {
  if (!(error instanceof ApiError) || error.code !== "approval_requires_person") return undefined;
  const body = (error.errorResponse as Json | null) ?? {};
  const details = body.details as Json | undefined;
  const path = typeof details?.action_path === "string" ? details.action_path : undefined;
  const web_url = path ? error.baseUrl.replace(/\/api\/v1\/?$/, "") + path : undefined;
  if (details?.proposal_id)
    return render({
      summary: "Proposed. A person must confirm this in infracodebase before it takes effect.",
      outcome: "proposed",
      ids: { proposal_id: String(details.proposal_id) },
      acted_on: actedOn(input),
      data: body,
      next: [{ person: "an approver", action: "confirm the proposal", when: "the change is not done until a person confirms it", ...(web_url && { web_url }) }],
      ...(web_url && { web_url }),
      ...(requestId && { request_id: requestId }),
    });
  return render(
    {
      summary: String(body.message ?? error.message) + " Nothing was saved.",
      outcome: "refused",
      ids: {},
      acted_on: actedOn(input),
      data: body,
      next: web_url
        ? [{ person: "a person who can decide", action: "make this decision in infracodebase", when: "agents may not make it", web_url }]
        : [{ person: "an enterprise admin", action: "let agents approve this kind of change in Settings, Agent access, or make it in infracodebase", when: "a person must approve this change" }],
      ...(web_url && { web_url }),
      ...(requestId && { request_id: requestId }),
    },
    true,
  );
}

/** The run an evaluation_in_progress answer names, if this is one. */
function runningEvaluation(error: unknown): string | undefined {
  if (!(error instanceof ApiError) || error.code !== "evaluation_in_progress") return undefined;
  const id = ((error.errorResponse as Json | null)?.details as Json | undefined)?.evaluation_id;
  return typeof id === "string" ? id : undefined;
}

function errorResult(tool: GroupedTool, input: Args, r: Route, error: unknown, requestId?: string): LayoutResult {
  const approval = approvalResult(error, input, requestId);
  if (approval) return approval;
  const body: Json =
    error instanceof ApiError
      ? ((error.errorResponse as Json | null) ?? { message: error.message })
      : error instanceof z.ZodError
        ? argumentsError(error)
        : { message: error instanceof Error ? error.message : String(error) };
  const next: Json[] = [];
  const running = runningEvaluation(error);
  if (running && tool.wait)
    next.push({ tool: tool.name, arguments: { evaluation_id: running, wait: 300 }, when: "wait for the running evaluation to finish" });
  if (error instanceof ApiError && error.status === 412) {
    // Spec 3.3: a lost race names the read that returns the current version.
    next.push({ tool: "read_operation", arguments: { tool: tool.name, arguments: { ...input, action: undefined } }, when: "read the current version and its ETag, show the person what changed, then retry" });
  }
  return render(
    {
      summary: (body.message as string | undefined) ?? "The call failed.",
      ids: running ? { evaluation_id: running } : {},
      acted_on: actedOn(input),
      data: body,
      next,
      ...(requestId && { request_id: requestId }),
    },
    true,
  );
}

/** Spec 3.6, layer 2: before a decision runs, the person confirms in their
 * own client. Returns a result to send instead of calling, or undefined to go on. */
export async function confirmDecision(tool: GroupedTool, input: Args, confirm?: Confirm): Promise<LayoutResult | undefined> {
  if (tool.name !== "decide") return undefined;
  const message =
    "Confirm this decision: " + String(input.decision ?? "decide") + " the " + String(input.kind ?? "item").replaceAll("_", " ") +
    (input.id ? " " + String(input.id) : "") +
    (input.reason ? '. Reason: "' + String(input.reason) + '"' : "") + ".";
  const answer = confirm ? await confirm(message) : "unsupported";
  if (answer === "accept") return undefined;
  if (answer === "unsupported") return undefined; // the server records a proposal unless agents may approve
  return render({
    summary: "The person declined, so nothing was sent.",
    outcome: "refused",
    ids: {},
    acted_on: actedOn(input),
    data: {},
    next: [],
  });
}
