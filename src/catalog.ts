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
  argumentsError,
  confirmation,
  withClientId,
  type GroupedTool,
  type LayoutResult,
  type RawResult,
  type ToolDirectory,
} from "./grouped.js";
import { importRulesTool, runImportRules } from "./import-rules.js";
import { localDiagram } from "./local-diagrams.js";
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
      if (error instanceof ApiError && error.code === "approval_requires_person") {
        const layout = {
          summary: "Proposed. A person must confirm this in infracodebase before it takes effect.",
          outcome: "proposed",
          ids: {},
          acted_on: {},
          data: error.errorResponse ?? {},
          next: [{ person: "an approver", action: "confirm the proposal", when: "the change is not done until a person confirms it" }],
        };
        return { structuredContent: layout, content: [{ type: "text", text: layout.summary + "\n" + JSON.stringify(layout) }] };
      }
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
    const call = async (id: string, args: Args) => {
      const result = await runById(byId.get(id)!, args);
      return { ...result, structuredContent: (result.structuredContent.data ?? {}) as Args };
    };
    const common = {
      enterprise_id: z.string().min(1).optional(),
      workspace_id: z.string().min(1).optional(),
      path: z.string().max(512).describe("The diagram file, such as .infracodebase/storage.json."),
      root_uri: z.string().optional().describe("Select a repository when the client has several workspace roots."),
      branch: z.string().optional().describe("With source or target branch: the branch to read or save."),
    };
    if (handWritten.has("get_diagram") && !registered.has("get_diagram")) {
      server.registerTool(
        "get_diagram",
        {
          title: "Show a diagram",
          description:
            "Use to show an architecture diagram and render it as an image. source local (the default) reads a .infracodebase/*.json file in the repository open in your client; source branch reads one saved on a branch of the workspace's repository. The result includes the file's digest, which edit_diagram needs to update it. Reading changes nothing. To check a draft you haven't saved, use check_diagram.",
          inputSchema: { ...common, source: z.enum(["local", "branch"]).default("local") },
          annotations: { title: "Show a diagram", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        },
        async (args, extra: Extra) =>
          withAgentSession(extra?._meta, async () => {
            if (args.source === "branch") return runById(byId.get("diagrams.branch.get")!, args as Args);
            return localDiagram("show_local_diagram", args as never, await listRoots(), call as never);
          }),
      );
      registered.add("get_diagram");
    }
    if (handWritten.has("edit_diagram") && !registered.has("edit_diagram")) {
      server.registerTool(
        "edit_diagram",
        {
          title: "Create or update a diagram",
          description:
            "Use to create or change an architecture diagram after the person reviews it. target local (the default) writes a .infracodebase/*.json file in the repository open in your client: leave out expected_digest to create a new file, or pass the digest get_diagram returned to update one, which refuses a file that changed since. target branch saves to a branch of the workspace's repository at the commit you read. layout auto (the default) positions the nodes first; layout keep saves the positions you give, such as ones check_diagram review helped you tune. Every diagram is validated and an invalid one is not written. Then show it with get_diagram.",
          inputSchema: {
            ...common,
            target: z.enum(["local", "branch"]).default("local"),
            diagram: z.record(z.string(), z.unknown()),
            expected_digest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
            layout: z
              .enum(["auto", "keep"])
              .default("auto")
              .describe("auto positions the nodes before saving; keep saves the positions as given."),
          },
          annotations: { title: "Create or update a diagram", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
        },
        async (args, extra: Extra) =>
          withAgentSession(extra?._meta, async () => {
            if (args.target === "branch") {
              let diagram: unknown = args.diagram;
              if (args.layout !== "keep") {
                const laidOut = await call("diagrams.layout", {
                  enterprise_id: args.enterprise_id,
                  workspace_id: args.workspace_id,
                  diagram,
                });
                if (laidOut.isError) return laidOut;
                diagram = laidOut.structuredContent.diagram;
              }
              return runById(byId.get("diagrams.branch.save")!, { ...(args as Args), diagram });
            }
            const mode = args.expected_digest ? "update_local_diagram" : "create_local_diagram";
            return localDiagram(mode, args as never, await listRoots(), call as never);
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
