import { withAgentSession } from "./client.js";
import { lock } from "proper-lockfile";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, mkdir, lstat, rename, unlink, link } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

const git = promisify(execFile);
const digest = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
const shape = {
  enterprise_id: z.string().min(1),
  workspace_id: z.string().min(1),
  root_uri: z
    .string()
    .optional()
    .describe("Select a repository when the client has multiple workspace roots."),
  path: z
    .string()
    .max(512)
    .regex(/^\.infracodebase\/[a-zA-Z0-9][a-zA-Z0-9._-]*\.json$/),
};
const names = ["show_local_diagram", "create_local_diagram", "update_local_diagram"] as const;
type Mode = (typeof names)[number];
const descriptions = {
  show_local_diagram:
    "Read a diagram from the current Git repository and display it using the authorized workspace's renderer. Select a file inside a root shared by the client. The result includes its digest and branch link. Use the digest with update_local_diagram after the user reviews a change. Reading the diagram leaves the repository and remote branch unchanged.",
  create_local_diagram:
    "Create a diagram in the local repository from the infrastructure you inspected. Supply the intended nodes and connections and choose an unused path inside a Git root shared by the client. Requires workspace diagram access and permission to write that local file. Layout, validation and rendering finish before the file is created. Call show_local_diagram to inspect it.",
  update_local_diagram:
    "Update an existing diagram in the local Git repository after reviewing the change with the user. Call show_local_diagram first and pass its original digest with the complete revised diagram. The workspace must allow diagram rendering and the file must be writable. A stale digest refuses the edit. Read the file again with show_local_diagram to verify the result.",
};
type Result = {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content: unknown[];
};
type Call = (id: string, args: Record<string, unknown>) => Promise<Result>;
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";

async function readDiagram(file: string) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 1_000_000)
      throw Error("Choose a diagram file under one megabyte.");
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}
async function checkout(roots: string[], requested?: string) {
  const directories = roots
    .filter((uri) => uri.startsWith("file:"))
    .map((uri) => fileURLToPath(uri));
  const allowed = await Promise.all(
    (directories.length ? directories : [process.cwd()]).map((d) => realpath(d)),
  );
  if (!requested && allowed.length !== 1)
    throw Error("Choose a root_uri from the client’s workspace roots.");
  const selected = requested ? await realpath(fileURLToPath(requested)) : allowed[0];
  if (!allowed.includes(selected))
    throw Error("Choose a repository from the client’s workspace roots.");
  const { stdout } = await git("git", ["-C", selected, "rev-parse", "--show-toplevel"], {
    timeout: 5000,
  });
  const top = await realpath(stdout.trim());
  if (directories.length && !allowed.some((d) => d === top || top.startsWith(d + path.sep)))
    throw Error("Open the Git repository root to edit its diagrams.");
  return top;
}
/** A local diagram call; any error result from the instance comes back as its own result. */
export async function localDiagram(...args: Parameters<typeof runLocalDiagram>): Promise<CallToolResult> {
  try {
    return await runLocalDiagram(...args);
  } catch (error) {
    if (error instanceof DiagramDenial) return error.result;
    throw error;
  }
}
async function runLocalDiagram(
  mode: Mode,
  args: z.infer<z.ZodObject<typeof shape>> & {
    diagram?: Record<string, unknown>;
    expected_digest?: string;
    layout?: "auto" | "keep";
  },
  roots: string[],
  call: Call,
): Promise<CallToolResult> {
  const root = await checkout(roots, args.root_uri),
    dir = path.join(root, ".infracodebase"),
    file = path.join(root, args.path);
  if (!shape.path.safeParse(args.path).success)
    throw Error("Choose a diagram JSON file in .infracodebase.");
  if (
    await lstat(dir).then(
      (s) => !s.isDirectory(),
      (err) => {
        if (missing(err)) return false;
        throw err;
      },
    )
  )
    throw Error("The .infracodebase path must be a repository directory.");
  const { stdout } = await git("git", ["-C", root, "branch", "--show-current"], { timeout: 5000 });
  const branch = stdout.trim() || undefined;
  const invoke = async (id: string, input: Record<string, unknown>) => {
    const result = await call(id, {
      workspace_id: args.workspace_id,
      enterprise_id: args.enterprise_id,
      ...input,
    });
    if (result.isError) throw new DiagramDenial(result as CallToolResult);
    if (!result.structuredContent) throw Error("The instance returned no diagram result.");
    return result.structuredContent;
  };
  const before = await readDiagram(file).catch((err) => {
    if (missing(err)) return null;
    throw err;
  });
  if (mode === "create_local_diagram" && before !== null)
    throw Error("A diagram already exists at this path.");
  if (mode !== "create_local_diagram" && before === null)
    throw Error("The diagram was not found in this repository.");
  if (mode === "update_local_diagram" && args.expected_digest !== digest(before!))
    throw Error("The local file changed. Read it again before editing.");
  let diagram: unknown = mode === "show_local_diagram" ? JSON.parse(before!) : args.diagram;
  if (mode !== "show_local_diagram" && args.layout !== "keep")
    diagram = (await invoke("diagrams.layout", { diagram })).diagram;
  const validation = await invoke("diagrams.validate", { diagram });
  if (!validation.valid && mode !== "show_local_diagram")
    return {
      isError: true,
      structuredContent: validation,
      content: [{ type: "text", text: JSON.stringify(validation.issues) }],
    };
  const rendered = await invoke("diagrams.render", {
    diagram,
    format: "png",
    branch,
    path: args.path,
  });
  if (rendered.mime_type !== "image/png" || typeof rendered.data !== "string")
    throw Error("The instance returned an invalid image.");
  const bytes = mode === "show_local_diagram" ? before! : JSON.stringify(diagram, null, 2) + "\n";
  if (mode !== "show_local_diagram") {
    await mkdir(dir, { recursive: true });
    if ((await realpath(dir)) !== dir)
      throw Error("Choose the repository’s own diagram directory.");
    const temp = path.join(dir, "." + randomUUID() + ".tmp");
    const handle = await open(temp, "wx", 0o600);
    try {
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      if (mode === "create_local_diagram") {
        await link(temp, file);
      } else {
        const release = await lock(file, {
          realpath: false,
          retries: { retries: 6, minTimeout: 20, maxTimeout: 100 },
        });
        try {
          if (digest(await readDiagram(file)) !== args.expected_digest)
            throw Error("The diagram changed during rendering. Read it again.");
          await rename(temp, file);
        } finally {
          await release();
        }
      }
    } finally {
      await unlink(temp).catch((err) => {
        if (!missing(err)) throw err;
      });
    }
  }
  // Compared with the upstream branch as of the last fetch. A branch with no
  // upstream has not been pushed at all, which is not the same as differing.
  const upstream = branch
    ? await git("git", ["-C", root, "rev-parse", "--verify", "--quiet", "@{upstream}"], { timeout: 5000 }).then(
        () => true,
        () => false,
      )
    : false;
  const published =
    upstream &&
    (await git("git", ["-C", root, "show", "@{upstream}:" + args.path], {
      maxBuffer: 1_000_000,
      timeout: 5000,
    }).then(
      (r) => r.stdout === bytes,
      () => false,
    ));
  const webUrl = typeof rendered.web_url === "string" ? rendered.web_url : undefined;
  const next = published
    ? "Open the published diagram."
    : branch
      ? "Commit and push " + branch + " to see this version in infracodebase."
      : "Check out a branch and push it to see this version in infracodebase.";
  // Say which copy this is: the file in the local checkout, which may differ
  // from what the branch holds until it is committed and pushed.
  const which =
    "The local working copy of " +
    args.path +
    (branch ? " on " + branch : "") +
    (published
      ? ", the same as the pushed branch as of the last fetch. "
      : !branch
        ? ". "
        : upstream
          ? ", not the same as the pushed branch as of the last fetch. "
          : ", a branch that has not been pushed. ");
  return {
    structuredContent: {
      source: "local",
      diagram,
      path: args.path,
      digest: digest(bytes),
      branch: branch ?? null,
      published: !!published,
      web_url: webUrl ?? null,
      issues: validation.issues,
      score: typeof validation.score === "number" ? validation.score : null,
    },
    content: [
      { type: "text", text: which + next + (webUrl ? " " + webUrl : "") },
      { type: "image", mimeType: "image/png", data: rendered.data },
    ],
  };
}
class DiagramDenial extends Error {
  constructor(readonly result: CallToolResult) {
    super("Diagram operation refused");
  }
}
export function registerLocalDiagrams(
  server: McpServer,
  registered: Set<string>,
  listRoots: () => Promise<string[]>,
  call: Call,
) {
  if (registered.has(names[0])) return;

  const readInput = z.object(shape);
  const createInput = readInput.extend({ diagram: z.record(z.string(), z.unknown()) });
  const inputs = {
    show_local_diagram: readInput,
    create_local_diagram: createInput,
    update_local_diagram: createInput.extend({
      expected_digest: z.string().regex(/^[a-f0-9]{64}$/),
    }),
  };
  for (const name of names) {
    server.registerTool(
      name,
      {
        description: descriptions[name],
        inputSchema: inputs[name].meta({
          examples: [
            {
              enterprise_id: "selected-enterprise-id",
              workspace_id: "selected-workspace-id",
              path: ".infracodebase/storage.json",
              ...(name !== "show_local_diagram" && {
                diagram: {
                  name: "Storage access",
                  nodes: [{ id: "storage", label: "Storage" }],
                  edges: [],
                },
              }),
              ...(name === "update_local_diagram" && {
                expected_digest: "0123456789abcdef".repeat(4),
              }),
            },
          ],
        }),
        annotations: { readOnlyHint: name === "show_local_diagram", openWorldHint: false },
      },
      async (args, extra) => {
        try {
          return await withAgentSession(extra?._meta, async () =>
            localDiagram(name, args, await listRoots(), call),
          );
        } catch (error) {
          if (error instanceof DiagramDenial) return error.result;
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: error instanceof Error ? error.message : "Could not open the diagram.",
              },
            ],
          };
        }
      },
    );
    registered.add(name);
  }
}
