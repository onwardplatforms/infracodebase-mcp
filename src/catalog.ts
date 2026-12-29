/**
 * Registers an instance's grouped catalog (docs/mcp-tool-consolidation-spec.md):
 * grouped tools from the manifest, the hand-written tools, discovery, calls by
 * ID split into reads and writes, and the legacy names for 90 days.
 */
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ApiError, withAgentSession } from "./client.js";
import {
  confirmDecision,
  executeGrouped,
  type GroupedContext,
  actedOn,
  argumentsError,
  confirmation,
  withClientId,
  type GroupedTool,
  approvalResult,
  type LayoutResult,
  type RawResult,
  type ToolDirectory,
} from "./grouped.js";
import { importRulesTool, runImportRules } from "./import-rules.js";
import { localDiagram } from "./local-diagrams.js";
import { session } from "./session-context.js";
import { noteFilledIn } from "./sign-in.js";
import { GROUPED_DESCRIPTIONS } from "./tools/validation.js";
import type { prepare, Tool } from "./manifest.js";

type Args = Record<string, unknown>;
type Prepared = ReturnType<typeof prepare>;
type HandWritten = { name: string; title: string; toolset: string; effect: "read" | "write"; openWorld?: boolean; operations: string[] };
type Alias = { name: string; replaced_by: string; arguments: Args };

export type GroupedCatalog = {
  grouped_tools: GroupedTool[];
  hand_written_tools: HandWritten[];
  by_id: string[];
  legacy_aliases: Alias[];
  toolsets: Record<string, { label: string; in_all: boolean }>;
  toolset_instructions: Record<string, string>;
};

/** Curated package tools that remain hand-written (spec 3.8). Others named in
 * the manifest's hand-written list are implemented in this module. */
const curatedHandWritten = new Set(["get_workspace_context", "plan_workspace_setup", "setup_workspace"]);

type Extra = {
  _meta?: { progressToken?: string | number } & Record<string, unknown>;
  sendNotification?: (n: {
    method: "notifications/progress";
    params: { progressToken: string | number; progress: number; total?: number; message?: string };
  }) => Promise<void>;
  signal?: AbortSignal;
};

export function registerGroupedCatalog(
  server: McpServer,
  options: {
    catalog: GroupedCatalog;
    operations: Prepared[];
    /** The bundled full catalog, to tell "not available to you" from "doesn't exist". */
    known: Tool[];
    registered: Set<string>;
    curated: {
      load: (enabled: Set<string>, live?: undefined, only?: Set<string>, descriptions?: Record<string, string>) => void;
    };
    listRoots: () => Promise<string[]>;
    enabled: Set<string>;
  },
) {
  const { catalog, operations, registered, curated, listRoots, enabled } = options;
  const byId = new Map(operations.map((op) => [op.tool.operation_id, op]));
  const grouped = new Map(catalog.grouped_tools.map((tool) => [tool.name, tool]));
  const aliases = new Map(catalog.legacy_aliases.map((alias) => [alias.name, alias]));
  const handWritten = new Map(catalog.hand_written_tools.map((tool) => [tool.name, tool]));
  const toolsetOf = (name: string) => grouped.get(name)?.toolset ?? handWritten.get(name)?.toolset;
  const isEnabled = (toolset: string) =>
    enabled.has(toolset) || (enabled.has("all") && catalog.toolsets[toolset]?.in_all !== false);

  const directory: ToolDirectory = new Map();
  const refreshDirectory = () => {
    for (const [name, tool] of [...grouped, ...handWritten])
      directory.set(name, { toolset: tool.toolset, loaded: registered.has(name) });
  };

  // Which grouped tool and selector reach each operation, for search (spec 4.4).
  const reachedBy = new Map<string, { tool: string; select?: Record<string, string>; include?: string }>();
  for (const tool of catalog.grouped_tools)
    for (const route of tool.routes)
      if (!reachedBy.has(route.operation_id))
        reachedBy.set(route.operation_id, { tool: tool.name, ...(route.select && { select: route.select }), ...(route.include && { include: route.include }) });
  for (const tool of catalog.hand_written_tools)
    for (const id of tool.operations) if (!reachedBy.has(id)) reachedBy.set(id, { tool: tool.name });

  async function invoke(operationId: string, args: Args, opts: { headers?: Record<string, string> } = {}): Promise<RawResult> {
    const op = byId.get(operationId);
    if (!op) throw new Error("The operation " + operationId + " is not available to this credential on this instance.");
    const result = await op.invoke(args, { headers: opts.headers });
    const data = result.data && result.readLink ? { ...result.data, uri: result.readLink } : result.data;
    return { status: result.status, data, etag: result.etag, requestId: result.requestId, pageReduced: result.pageReduced };
  }

  function context(extra: Extra | undefined, headers?: Record<string, string>): GroupedContext {
    const token = extra?._meta?.progressToken;
    return {
      invoke: (id, args) => invoke(id, args, { headers }),
      operation: (id) => {
        const op = byId.get(id)?.tool;
        if (!op) return undefined;
        return {
          inputSchema: op.inputSchema as GroupedContext extends never ? never : { properties?: Record<string, unknown>; required?: string[] },
          idempotencyArg: op.binding.header_args["Idempotency-Key"],
          waitArg: !!(op.inputSchema.properties as Args | undefined)?.wait,
          pathArgs: Object.values(op.binding.path_args),
        };
      },
      directory,
      signal: extra?.signal,
      ...(token !== undefined &&
        extra?.sendNotification && {
          progress: (progress, total, message) =>
            extra.sendNotification!({ method: "notifications/progress", params: { progressToken: token, progress, total, message } }),
        }),
    };
  }

  /** Spec 3.6, layer 2: ask the person in their own client before a decision. */
  async function confirm(message: string): Promise<"accept" | "decline" | "unsupported"> {
    if (!server.server.getClientCapabilities()?.elicitation) return "unsupported";
    try {
      const answer = await server.server.elicitInput({
        message,
        requestedSchema: {
          type: "object",
          properties: { confirm: { type: "boolean", title: "Make this decision", default: true } },
          required: ["confirm"],
        },
      });
      return confirmation(answer);
    } catch {
      return "unsupported";
    }
  }

  async function runGrouped(tool: GroupedTool, args: Args, extra?: Extra): Promise<LayoutResult> {
    refreshDirectory();
    if (tool.name === "decide") {
      const message = await describeDecision(args, extra);
      const answer = await confirm(message);
      if (answer === "decline") return (await confirmDecision(tool, args, async () => "decline"))!;
      // Spec 3.6, layer 3: a client that can't ask gets a proposal for a person to confirm.
      const headers = answer === "unsupported" ? { "X-Infracodebase-Confirmation": "unavailable" } : undefined;
      return executeGrouped(tool, args, context(extra, headers));
    }
    return executeGrouped(tool, args, context(extra));
  }

  /** Names, not IDs, in the confirmation: the item, who asked, the decision and reason. */
  async function describeDecision(args: Args, extra?: Extra) {
    let item: Args | undefined;
    try {
      const pending = await context(extra).invoke("decisions.pending.list", {
        ...(args.enterprise_id !== undefined && { enterprise_id: args.enterprise_id }),
        ...(args.kind !== undefined && { kind: args.kind }),
      });
      item = ((pending.data?.data as Args[] | undefined) ?? []).find((row) => row.id === args.id);
    } catch {
      item = undefined;
    }
    const who = (item?.requested_by as Args | undefined)?.name;
    const where = (item?.workspace as Args | undefined)?.name;
    return [
      String(args.decision ?? "Decide").replace(/^./, (c) => c.toUpperCase()) +
        " " + String(args.kind ?? "item").replaceAll("_", " ") + ": " + String(item?.title ?? args.id ?? ""),
      who ? "Requested by " + who + (where ? " in " + where : "") + "." : where ? "In " + where + "." : "",
      item?.reason ? "Their reason: " + String(item.reason) : "",
      args.reason ? "Your reason: " + String(args.reason) : "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  function registerGroupedTool(tool: GroupedTool) {
    if (registered.has(tool.name)) return;
    // Selector errors teach (spec 4.3), so the executor validates, not the SDK.
    const input = z.looseObject({}).meta({ ...tool.inputSchema, examples: tool.examples });
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: input,
        outputSchema: z.looseObject({}).meta(tool.outputSchema),
        annotations: tool.annotations,
      },
      (args: Args, extra: Extra) => withAgentSession(extra?._meta, () => runGrouped(tool, args, extra)),
    );
    registered.add(tool.name);
  }

  /** A call by ID gets the same result layout as a tool (spec 4.6). */
  async function runById(op: Prepared, args: Args): Promise<LayoutResult> {
    try {
      const keyField = op.tool.binding.header_args["Idempotency-Key"];
      const keyed = keyField && args[keyField] === undefined ? { ...args, [keyField]: crypto.randomUUID() } : args;
      const withKey = withClientId(op.tool.inputSchema as { required?: string[] }, keyed, keyField ? (keyed[keyField] as string) : undefined);
      const result = await invoke(op.tool.operation_id, withKey);
      const data = result.data ?? {};
      const ids: Record<string, string> = {};
      for (const [field, value] of Object.entries(data))
        if (field.endsWith("_id") && typeof value === "string") ids[field] = value;
      const isWrite = !op.tool.annotations.readOnlyHint;
      const layout = {
        summary: op.tool.name + (isWrite ? " applied." : " read."),
        ...(isWrite && { outcome: result.status === 202 ? "queued" : "applied" }),
        ids,
        acted_on: {},
        data: result.etag ? { ...data, etag: data.etag ?? result.etag } : data,
        next: [],
        ...(result.requestId && { request_id: result.requestId }),
      };
      return { structuredContent: layout, content: [{ type: "text", text: layout.summary + "\n" + JSON.stringify(layout) }] };
    } catch (error) {
      const approval = approvalResult(error, args);
      if (approval) return approval;
      const body =
        error instanceof ApiError
          ? (error.errorResponse ?? { message: error.message })
          : error instanceof z.ZodError
            ? argumentsError(error, op.tool.inputSchema as { properties?: Record<string, unknown>; required?: string[] })
            : { message: error instanceof Error ? error.message : String(error) };
      const layout = { summary: String((body as Args).message ?? "The call failed."), ids: {}, acted_on: {}, data: body, next: [] };
      return { isError: true, structuredContent: layout, content: [{ type: "text", text: layout.summary + "\n" + JSON.stringify(layout) }] };
    }
  }

  const refuse = (text: string): LayoutResult => ({
    isError: true,
    structuredContent: { summary: text, ids: {}, data: { code: "invalid_request", message: text }, next: [] },
    content: [{ type: "text", text }],
  });

  /** read_operation and call_operation: by operation ID, or by a tool's name
   * when the client didn't refresh its list after enable_toolsets (spec 4.4). */
  function byIdTool(name: "read_operation" | "call_operation") {
    const reads = name === "read_operation";
    server.registerTool(
      name,
      {
        title: reads ? "Call a read by ID" : "Call a change by ID",
        description: reads
          ? "Use to read something no loaded tool covers. Pass operation_id from search_operations, or tool with a tool's name (including one whose toolset your client hasn't loaded), plus its arguments. Only reads are accepted here, so it never changes anything; changes go through call_operation. Every call checks your credential and the target, and returns the same result layout as a tool, with next steps."
          : "Use to make a change no loaded tool covers, such as a rare deletion or administration step. Pass operation_id from search_operations, or tool with a write tool's name (including one whose toolset your client hasn't loaded), plus its arguments. Reads are refused here; use read_operation. Every call checks your credential, the target and any approval the change needs, and reports the outcome: applied, proposed for a person's review, queued, or refused. Show the person the change before calling.",
        inputSchema: z
          .object({
            operation_id: z.string().optional(),
            tool: z.string().optional(),
            arguments: z.record(z.string(), z.unknown()).default({}),
          })
          .meta({
            examples: reads
              ? [{ operation_id: "workspaces.groups.list", arguments: { enterprise_id: "01902df9-e8d1-47bb-b83b-f8da70abe001" } }]
              : [{ tool: "edit_ruleset", arguments: { scope: "enterprise", ruleset_id: "01902df9-e8d1-47bb-b83b-f8da70abe003" } }],
          }),
        annotations: {
          title: reads ? "Call a read by ID" : "Call a change by ID",
          readOnlyHint: reads,
          destructiveHint: !reads,
          idempotentHint: reads,
          openWorldHint: false,
        },
      },
      async ({ operation_id, tool: toolName, arguments: raw }, extra: Extra) =>
        withAgentSession(extra?._meta, async () => {
          let args = raw as Args;
          let target = toolName;
          if (target && aliases.has(target)) {
            const alias = aliases.get(target)!;
            args = { ...alias.arguments, ...args };
            target = alias.replaced_by;
          }
          if (target) {
            const tool = grouped.get(target);
            const own = handWritten.get(target);
            // A hand-written tool runs only as itself: say how to load it.
            if (!tool && own)
              return refuse(
                target + (registered.has(target) ? " is loaded: call it directly." : " runs only as its own tool: call enable_toolsets with toolsets [\"" + own.toolset + "\"], then call " + target + "."),
              );
            if (!tool) return refuse("Unknown tool " + target + ". Use search_operations to find one.");
            if (tool.annotations.readOnlyHint !== reads)
              return refuse(target + (reads ? " makes changes; use call_operation." : " only reads; use read_operation."));
            return runGrouped(tool, args, extra);
          }
          if (!operation_id) return refuse("Pass operation_id or tool.");
          const op = byId.get(operation_id);
          if (!op) return refuse("Unknown or unavailable operation " + operation_id + ". Use search_operations to find one.");
          if (op.tool.annotations.readOnlyHint !== reads)
            return refuse(operation_id + (reads ? " makes changes; use call_operation." : " only reads; use read_operation."));
          return runById(op, args);
        }),
    );
    registered.add(name);
  }

  function registerDiagrams() {
    if (!["get_diagram", "edit_diagram"].some((n) => handWritten.has(n))) return;
    // The diagram tools take the IDs get_workspace_context resolved for this
    // repository when the agent leaves them out, as grouped tools do, except a
    // branch save's workspace_id (below). The session's enterprise fills in only
    // for the session's own workspace: another workspace may be in another
    // enterprise, and a guessed one would read as "workspace not found".
    const withSession = (args: Args): Args => {
      const sessionWorkspace = args.workspace_id === undefined || args.workspace_id === session.workspace?.id;
      if ((args.workspace_id === undefined && session.workspace) || (sessionWorkspace && !args.enterprise_id && session.enterprise))
        noteFilledIn();
      return {
        ...args,
        enterprise_id: args.enterprise_id ?? (sessionWorkspace ? session.enterprise?.id : undefined),
        workspace_id: args.workspace_id ?? session.workspace?.id,
      };
    };
    // An operation takes only its own arguments; source, target, layout and
    // root_uri belong to the tool.
    // `own` is the calling tool's own contract. An argument error from the
    // operation underneath is reported in those terms: the operation also takes
    // slugs, and lacks the tool's target and layout, so its lists misled agents.
    const runOwn = async (id: string, args: Args, own?: { accepts: string[]; required: string[] }) => {
      const op = byId.get(id)!;
      const accepted = Object.keys((op.tool.inputSchema as { properties?: Args }).properties ?? {});
      const filled = withSession(args);
      const result = await runById(
        op,
        Object.fromEntries(Object.entries(filled).filter(([k, v]) => v !== undefined && accepted.includes(k))),
      );
      const data = result.structuredContent?.data as Args | undefined;
      if (!own || data?.code !== "invalid_arguments") return result;
      const layout: Args = { ...(result.structuredContent as Args), acted_on: actedOn(filled), data: { ...data, accepts: own.accepts, required: own.required } };
      return { ...result, structuredContent: layout, content: [{ type: "text" as const, text: String(layout.summary) + "\n" + JSON.stringify(layout) }] };
    };
    const call = async (id: string, args: Args) => {
      const result = await runOwn(id, args);
      return { ...result, structuredContent: (result.structuredContent.data ?? {}) as Args };
    };
    // A branch read or save takes neither root_uri nor expected_digest, which
    // select and guard a local file; its contract is the rest of the tool's input.
    const branchContract = (shape: Record<string, unknown>, required: string[]) => ({
      accepts: Object.keys(shape).filter((k) => k !== "root_uri" && k !== "expected_digest"),
      required,
    });
    // A branch save commits to a repository: these are refused when absent, never inferred.
    const branchSaveNeeds = ["workspace_id", "branch", "expected_sha", "message"] as const;
    const common = {
      enterprise_id: z.string().min(1).optional(),
      workspace_id: z.string().min(1).optional(),
      path: z.string().max(512).describe("The diagram file, such as .infracodebase/storage.json."),
      root_uri: z.string().optional().describe("Select a repository when the client has several workspace roots."),
      branch: z.string().optional().describe("With source or target branch: the branch to read or save."),
    };
    const getInput = { ...common, source: z.enum(["local", "branch"]).default("local") };
    if (handWritten.has("get_diagram") && !registered.has("get_diagram")) {
      server.registerTool(
        "get_diagram",
        {
          title: "Show a diagram",
          description:
            "Use to show an architecture diagram and render it as an image. source local (the default) reads a .infracodebase/*.json file in the repository open in your client; source branch reads one saved on a branch of the workspace's repository. The result includes the file's digest, which edit_diagram needs to update it. Reading changes nothing. To check a draft you haven't saved, use check_diagram.",
          inputSchema: getInput,
          annotations: { title: "Show a diagram", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        },
        async (args, extra: Extra) =>
          withAgentSession(extra?._meta, async () => {
            if (args.source === "branch")
              return runOwn("diagrams.branch.get", args as Args, branchContract(getInput, ["source", "branch", "path"]));
            return localDiagram("show_local_diagram", withSession(args) as never, await listRoots(), call as never);
          }),
      );
      registered.add("get_diagram");
    }
    const editInput = {
      ...common,
      target: z.enum(["local", "branch"]).default("local"),
      diagram: z.record(z.string(), z.unknown()),
      expected_digest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
      // A branch save commits on top of the commit read, so it needs that
      // commit and a message; without them here the call loses them.
      expected_sha: z
        .string()
        .regex(/^[0-9a-f]{40}$/)
        .optional()
        .describe("With target branch: the commit_sha get_diagram source branch returned. A branch that moved since refuses the save."),
      message: z.string().min(1).max(2000).optional().describe("With target branch: the commit message."),
      new_branch: z
        .string()
        .max(200)
        .optional()
        .describe("With target branch: save to this new branch, created from branch at expected_sha."),
      layout: z
        .enum(["auto", "keep"])
        .default("auto")
        .describe("auto positions the nodes before saving; keep saves the positions as given."),
    };
    if (handWritten.has("edit_diagram") && !registered.has("edit_diagram")) {
      server.registerTool(
        "edit_diagram",
        {
          title: "Create or update a diagram",
          description:
            "Use to create or change an architecture diagram after the person reviews it. target local (the default) writes a .infracodebase/*.json file in the repository open in your client: leave out expected_digest to create a new file, or pass the digest get_diagram returned to update one, which refuses a file that changed since. target branch saves to branch in the workspace_id you pass (required, never inferred) on top of expected_sha, the commit_sha get_diagram source branch returned, with message; the default branch is never changed directly, so to change it pass new_branch, a new branch made from it at expected_sha (no pull request is opened, and the push starts that branch's usual compliance check). layout auto (the default) positions the nodes first; layout keep saves the positions you give. Every diagram is validated and an invalid one is not written. Then show it with get_diagram.",
          inputSchema: editInput,
          annotations: { title: "Create or update a diagram", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
        },
        async (args, extra: Extra) =>
          withAgentSession(extra?._meta, async () => {
            if (args.target === "branch") {
              // A branch save commits to a repository, so it never falls back to
              // the session's workspace: a dropped workspace_id would otherwise
              // commit to whichever repository this folder is linked to.
              const absent = branchSaveNeeds.filter((k) => !args[k]);
              if (absent.length)
                return refuse(
                  "Pass " + absent.join(", ").replace(/, ([^,]*)$/, " and $1") +
                    " to save to a branch. Nothing was saved. A branch save names its workspace_id every time; get_diagram with source branch gives the commit_sha to use as expected_sha.",
                );
              let diagram: unknown = args.diagram;
              if (args.layout !== "keep") {
                const laidOut = await call("diagrams.layout", { ...(args as Args), diagram });
                if (laidOut.isError) return laidOut;
                diagram = laidOut.structuredContent.diagram;
              }
              return runOwn(
                "diagrams.branch.save",
                { ...(args as Args), diagram },
                branchContract(editInput, ["target", ...branchSaveNeeds, "path", "diagram"]),
              );
            }
            const mode = args.expected_digest ? "update_local_diagram" : "create_local_diagram";
            return localDiagram(mode, withSession(args) as never, await listRoots(), call as never);
          }),
      );
      registered.add("edit_diagram");
    }
  }

  function registerImportRules() {
    if (!handWritten.has("import_rules") || registered.has("import_rules")) return;
    const tool = importRulesTool();
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: z.looseObject({}).meta(tool.inputSchema),
        annotations: tool.annotations,
      },
      (args: Args, extra: Extra) =>
        withAgentSession(extra?._meta, async () => {
          refreshDirectory();
          try {
            return await runImportRules(tool, grouped.get("get_rule_import"), args, context(extra), listRoots);
          } catch (error) {
            if (error instanceof ApiError) throw error;
            return refuse(error instanceof Error ? error.message : String(error));
          }
        }),
    );
    registered.add(tool.name);
  }

  function registerLegacy() {
    for (const alias of catalog.legacy_aliases) {
      if (registered.has(alias.name)) continue;
      const target = grouped.get(alias.replaced_by);
      if (!target) continue; // hand-written replacements keep their curated implementation below
      server.registerTool(
        alias.name,
        {
          title: target.title,
          description:
            "Deprecated: use " + alias.replaced_by +
            (Object.keys(alias.arguments).length ? " with " + JSON.stringify(alias.arguments) : "") +
            ". This name stops working 90 days after the new catalog shipped. " + target.description,
          inputSchema: z.looseObject({}).meta(target.inputSchema),
          annotations: target.annotations,
        },
        (args: Args, extra: Extra) =>
          withAgentSession(extra?._meta, () => runGrouped(target, { ...alias.arguments, ...args }, extra)),
      );
      registered.add(alias.name);
    }
    const curatedLegacy = new Set(catalog.legacy_aliases.filter((a) => !grouped.has(a.replaced_by)).map((a) => a.name));
    curated.load(new Set(["core"]), undefined, curatedLegacy);
  }

  function loadTools() {
    curated.load(
      new Set(["core"]),
      undefined,
      new Set([...curatedHandWritten].filter((n) => handWritten.has(n) && isEnabled(toolsetOf(n) ?? "core"))),
      GROUPED_DESCRIPTIONS,
    );
    for (const tool of catalog.grouped_tools) if (isEnabled(tool.toolset)) registerGroupedTool(tool);
    if (isEnabled("diagrams")) registerDiagrams();
    if (isEnabled("ruleset_authoring")) registerImportRules();
    if (enabled.has("legacy")) registerLegacy();
    refreshDirectory();
  }
  loadTools();
  byIdTool("read_operation");
  byIdTool("call_operation");

  server.registerTool(
    "search_operations",
    {
      title: "Find any operation",
      description:
        "Use to find how to do something no loaded tool obviously covers. Search by words; each match names the tool and selector that do it and whether its toolset is loaded, so call that tool (or enable its toolset). Only an operation with no tool comes back as an operation_id, to call with read_operation or call_operation. A match you can't use says so and why. With no query, lists the toolsets, what each is for, and whether each is loaded. Searching changes nothing.",
      inputSchema: {
        query: z.string().max(250).optional(),
        cursor: z.string().optional(),
        limit: z.number().int().min(1).max(12).optional(),
      },
      annotations: { title: "Find any operation", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ query, cursor, limit = 6 }) => {
      refreshDirectory();
      const term = query?.trim().toLowerCase() ?? "";
      if (!term) {
        const toolsets = Object.entries(catalog.toolsets).map(([name, info]) => ({
          toolset: name,
          for: info.label,
          loaded: isEnabled(name),
          tools: [...grouped.values(), ...handWritten.values()].filter((t) => t.toolset === name).map((t) => t.name),
        }));
        const result = { summary: "Toolsets on this instance.", ids: {}, data: { toolsets }, next: [] };
        return { structuredContent: result, content: [{ type: "text", text: result.summary + "\n" + JSON.stringify(result) }] };
      }
      const words = term.split(/[\s._-]+/).filter(Boolean);
      const live = new Set(byId.keys());
      const candidates: { key: string; rank: number; row: Args }[] = [];
      const stem = (w: string) => w.replace(/s$/, "");
      const asked = new Set(words.map(stem));
      const score = (names: string, text: string, id = "") => {
        if (!words.every((w) => (names + " " + text).includes(w))) return 0;
        // An operation whose ID is exactly the words asked for ("create
        // workspace" for workspaces.create) outranks one that merely mentions them.
        const parts = id.split(/[._]/).filter(Boolean).map(stem);
        const exact = parts.length > 0 && parts.length === asked.size && parts.every((p) => asked.has(p));
        return 1 + words.filter((w) => names.includes(w)).length + (exact ? 2 : 0);
      };
      for (const tool of [...grouped.values()]) {
        const rank = tool.name === term ? 100 : score(tool.name.toLowerCase() + " " + tool.title.toLowerCase(), tool.description.toLowerCase());
        if (rank) candidates.push({ key: "tool:" + tool.name, rank: rank + 1, row: { tool: tool.name, title: tool.title, toolset: tool.toolset, loaded: registered.has(tool.name), selectors: tool.selectors } });
      }
      // Hand-written tools (get_diagram, edit_diagram, ...) are found by name,
      // title and toolset name too, with the toolset that loads them.
      for (const tool of handWritten.values()) {
        const rank = tool.name === term ? 100 : score(tool.name.toLowerCase() + " " + tool.title.toLowerCase(), tool.toolset.toLowerCase());
        if (rank) candidates.push({ key: "tool:" + tool.name, rank: rank + 1, row: { tool: tool.name, title: tool.title, toolset: tool.toolset, loaded: registered.has(tool.name), ...(!registered.has(tool.name) && { load_with: { tool: "enable_toolsets", arguments: { toolsets: [tool.toolset] } } }) } });
      }
      for (const op of options.known) {
        const rank = op.operation_id === term || op.name === term ? 100 : score([op.name, op.operation_id].join(" ").toLowerCase(), op.description.toLowerCase(), op.operation_id.toLowerCase());
        if (!rank) continue;
        const via = reachedBy.get(op.operation_id);
        const available = live.has(op.operation_id);
        const row: Args = via
          ? { tool: via.tool, ...(via.select && { select: via.select }), ...(via.include && { include: [via.include] }), toolset: toolsetOf(via.tool), loaded: registered.has(via.tool), operation_id: op.operation_id }
          : { operation_id: op.operation_id, call_with: op.annotations.readOnlyHint ? "read_operation" : "call_operation", inputSchema: (byId.get(op.operation_id)?.tool ?? op).inputSchema, permission: op.permission };
        row.description = op.description;
        if (!available) {
          row.available = false;
          row.remedy = op.annotations.readOnlyHint
            ? "Your credential or role can't read this. Ask an enterprise admin for access."
            : "Your credential can't make this change. Use a token with Read and write access (Settings, Tokens) and a role that holds " + op.permission + ".";
        }
        candidates.push({ key: "op:" + op.operation_id, rank, row });
      }
      const seen = new Set<string>();
      const ranked = candidates
        .sort((a, b) => b.rank - a.rank || a.key.localeCompare(b.key))
        .filter(({ row }) => {
          // One row per tool and selector: an operation behind a tool shows as that tool.
          const k = row.tool ? String(row.tool) + JSON.stringify(row.select ?? {}) + JSON.stringify(row.include ?? []) : String(row.operation_id);
          if (seen.has(k)) return false;
          seen.add(k);
          return true;
        });
      const start = cursor ? ranked.findIndex((c) => c.key === cursor) + 1 : 0;
      if (cursor && !start) return refuse("Search again with the same query and its returned cursor.");
      const page = ranked.slice(start, start + limit);
      const nextCursor = start + page.length < ranked.length ? page.at(-1)?.key : undefined;
      const result = {
        summary: page.length + " of " + ranked.length + " matches." + (nextCursor ? " Pass next_cursor as cursor for more." : ""),
        ids: {},
        data: { data: page.map((c) => c.row), ...(nextCursor && { next_cursor: nextCursor }) },
        next: [],
      };
      return { structuredContent: result, content: [{ type: "text", text: result.summary + "\n" + JSON.stringify(result) }] };
    },
  );

  server.registerTool(
    "enable_toolsets",
    {
      title: "Load more tools",
      description:
        "Use when a step needs a tool from a toolset that isn't loaded, as a next step or search_operations says. Pass the toolset names. Clients that follow tool-list changes show the new tools at once; in one that doesn't, call them through read_operation or call_operation with tool and arguments. Loading tools changes nothing in infracodebase, and every call still checks your credential.",
      inputSchema: { toolsets: z.array(z.string()).min(1) },
      annotations: { title: "Load more tools", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ toolsets }) => {
      const known = new Set(["all", ...Object.keys(catalog.toolsets)]);
      const unknown = toolsets.filter((t) => !known.has(t));
      if (unknown.length) return refuse("Unknown toolsets: " + unknown.join(", ") + ". Known: " + [...known].join(", ") + ".");
      toolsets.forEach((t) => enabled.add(t));
      loadTools();
      const added = [...grouped.values(), ...handWritten.values()].filter((t) => toolsets.includes(t.toolset) || toolsets.includes("all")).map((t) => t.name);
      const result = {
        summary: "Loaded " + toolsets.join(", ") + ".",
        ids: {},
        data: {
          tools: added,
          instructions: toolsets.map((t) => catalog.toolset_instructions[t]).filter(Boolean),
        },
        next: [],
      };
      return { structuredContent: result, content: [{ type: "text", text: result.summary + "\n" + JSON.stringify(result) }] };
    },
  );
  for (const name of ["enable_toolsets", "search_operations"]) registered.add(name);
}
