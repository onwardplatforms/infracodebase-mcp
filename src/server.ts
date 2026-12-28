/**
 * MCP server setup and tool registration
 *
 * This is the user-hosted MCP server that runs locally via stdio transport
 * and calls the infracodebase REST API.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Config } from "./config.js";
import { FleetAnalytics, fleetAnalyticsDisabled } from "./fleet-analytics.js";
import { InfracodebaseClient } from "./client.js";
import { AuthSessionError } from "./oauth.js";
import { enableSignIn, SignInSession } from "./sign-in.js";
import { chosenEnterpriseResolver, settleEnterprise } from "./enterprise-choice.js";
import { forgetContext } from "./session-context.js";
import { manifestInstructions } from "./instructions.js";
import { enableTelemetry, observePreflight, ObservedStdioTransport } from "./telemetry.js";
import { curatedToolLoader } from "./tools/index.js";
import { initialToolsets, loadManifest, registerManifestTools } from "./manifest.js";
import { VERSION } from "./version.js";

export interface ServerContext {
  client: InfracodebaseClient;
  // Maps a known workspace back to its enterprise to avoid repeated API calls
  workspaceEnterpriseMap: Map<string, string>;
  /**
   * The workspace roots the connected client advertises (file:// URIs), used
   * to detect the current repo when a tool is called without repo_url. Empty
   * when the client does not support roots.
   */
  listRoots?: () => Promise<string[]>;
  /** Clears what is remembered about the signed-in account when its login is replaced. */
  onLoginReplaced?: Set<() => void>;
  /** The enterprise to use when a read tool is called without enterprise_id. */
  chosenEnterpriseId?: () => Promise<string | undefined>;
}

/**
 * Create and configure the MCP server
 */
export async function createServer(
  config: Config,
  observe = false,
  fleet?: FleetAnalytics,
  /** Lets tool calls open a browser sign-in. Absent when a token is configured. */
  signIn?: SignInSession,
  onLoginReplaced: Set<() => void> = new Set([forgetContext]),
): Promise<{
  server: McpServer;
  transport: StdioServerTransport;
  context: ServerContext;
}> {
  const client = new InfracodebaseClient({
    baseUrl: config.apiUrl,
    getAccessToken: signIn?.getAccessToken ?? config.getAccessToken,
    authKind: config.authKind,
  });

  const negotiated = await loadManifest(client);
  const server = new McpServer(
    { name: "infracodebase", version: VERSION },
    { instructions: manifestInstructions(negotiated?.catalog ?? null, initialToolsets()) },
  );

  const context: ServerContext = {
    client,
    workspaceEnterpriseMap: new Map(),
    onLoginReplaced,
    listRoots: async () => {
      if (!server.server.getClientCapabilities()?.roots) return [];
      const { roots } = await server.server.listRoots();
      return roots.map((root) => root.uri);
    },
    chosenEnterpriseId: chosenEnterpriseResolver({
      apiUrl: config.apiUrl,
      authKind: config.authKind,
      client,
      onLoginReplaced,
    }),
  };

  const registered = new Set<string>();
  if (signIn) enableSignIn(server, signIn, registered);
  const curated = curatedToolLoader(server, context, registered);
  await registerManifestTools(server, client, registered, curated, context.listRoots, negotiated);

  // Create stdio transport
  const transport =
    observe || fleet ? new ObservedStdioTransport(registered, fleet) : new StdioServerTransport();

  return { server, transport, context };
}

const log = (msg: string) => console.error(`[infracodebase-mcp] ${msg}`);

/**
 * Best-effort auth check at startup. Non-blocking. On success it reports who
 * the session belongs to, so the one line in the client's MCP log is enough to
 * confirm the right account and instance. On failure it distinguishes auth
 * failures (401/403) from connectivity failures (bad host/DNS/network) so the
 * warning points at the right fix. Never prevents startup, so a token that
 * recovers mid-session still works.
 */
async function preflight(client: InfracodebaseClient, apiUrl: string): Promise<void> {
  try {
    const me = await observePreflight(() => client.verifyToken());
    const who = me.email ? ` as ${me.email}` : "";
    const count = me.enterprises?.length;
    const enterprises =
      typeof count === "number" ? ` (${count} enterprise${count === 1 ? "" : "s"})` : "";
    log(`Ready - connected to ${apiUrl}${who}${enterprises}`);
  } catch (err) {
    if (err instanceof AuthSessionError) {
      if (err.kind === "missing" || err.kind === "expired") {
        log("Not signed in. The first tool call that needs it starts a browser sign-in.");
        return;
      }
      log(`⚠ ${err.message}`);
      return;
    }
    const status = (err as { status?: number }).status;
    if (status === 401 || status === 403) {
      log(`⚠ session rejected (HTTP ${status}) - sign in again with: infracodebase login`);
    } else {
      log(`⚠ could not reach ${apiUrl}`);
      log(`  Wrong endpoint? Set INFRACODEBASE_API_URL (or --api-url) to the correct URL.`);
    }
  }
}

function createSignIn(
  config: Config,
  onLoginReplaced: Set<() => void>,
  noOpen?: boolean,
): SignInSession {
  // Reads the saved login directly, so using it can't open another sign-in.
  const client = new InfracodebaseClient({
    baseUrl: config.apiUrl,
    getAccessToken: config.getAccessToken,
    authKind: "oauth",
    requestTimeoutMs: 5_000,
  });
  return new SignInSession({
    apiUrl: config.apiUrl,
    noOpen,
    onLoginReplaced: () => onLoginReplaced.forEach((clear) => clear()),
    describeUser: async () => (await client.verifyToken()).email,
    // As `infracodebase login` does: a saved enterprise must belong to whoever
    // just signed in.
    onSignedIn: async () => {
      await settleEnterprise({ apiUrl: config.apiUrl, client, forgetUnconfirmed: true });
    },
  });
}

/**
 * Start the MCP server
 */
export async function startServer(
  config: Config,
  options: { noOpen?: boolean } = {},
): Promise<void> {
  let shutdownTelemetry: (() => Promise<void>) | undefined;
  if (process.env.INFRACODEBASE_OTEL_ENABLED === "1") {
    try {
      const { startTelemetry } = await import("./telemetry-sdk.js");
      const sdk = startTelemetry();
      shutdownTelemetry = () => sdk.shutdown();
      enableTelemetry();
    } catch {
      log("OpenTelemetry failed to initialize");
    }
  }
  const fleet = fleetAnalyticsDisabled(process.env.INFRACODEBASE_MCP_ANALYTICS)
    ? undefined
    : new FleetAnalytics(config, log);
  const onLoginReplaced = new Set([forgetContext]);
  const signIn =
    config.authKind === "oauth"
      ? createSignIn(config, onLoginReplaced, options.noOpen)
      : undefined;
  // Without this an open sign-in keeps the process alive after its client quits.
  process.stdin.once("end", () => void signIn?.close());
  const { server, transport, context } = await createServer(
    config,
    Boolean(shutdownTelemetry),
    fleet,
    signIn,
    onLoginReplaced,
  );
  if (shutdownTelemetry || fleet) {
    let exiting = false;
    const flush = (exitCode: number) => {
      if (exiting) return;
      exiting = true;
      const deadline = setTimeout(() => process.exit(exitCode), 1_500);
      if (transport instanceof ObservedStdioTransport) transport.finishPending();
      void Promise.allSettled([shutdownTelemetry?.(), fleet?.close()]).then(([otel]) => {
        if (otel.status === "rejected") log("OpenTelemetry failed to flush");
        clearTimeout(deadline);
        process.exit(exitCode);
      });
    };
    process.once("beforeExit", flush);
    process.on("SIGTERM", () => flush(143));
    process.on("SIGINT", () => flush(130));
    // Close can happen while an exporter or an API request still holds the event loop open.
    process.stdin.once("end", () => flush(Number(process.exitCode ?? 0)));
  }

  // Log to stderr (stdout is used for MCP protocol)
  log("Server starting...");

  await server.connect(transport);

  // The health check reports the single source of truth: either
  // "Ready - connected to <url> as <who>" or a warning. Non-blocking, so the
  // stdio transport (already live above) stays up even if the API is down.
  void preflight(context.client, config.apiUrl);
}
