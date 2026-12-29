import { clientsFor } from "../setup/clients.js";

/** Build the CLI help text in one place so commands and examples stay aligned. */
export function buildUsage(packageName = "infracodebase"): string {
  return `infracodebase MCP server - brings compliance, rulesets, and governance to your local agent.

Get set up (signs you in and connects your MCP clients):
  npx -y @infracodebase/mcp@latest init

Usage: npx -y @infracodebase/mcp@latest [command] [--api-url=<url>]
       ${packageName} [command] [--api-url=<url>]   (global install)

Commands:
  init              Sign in, then add the server to your MCP clients
  (no command)      In a terminal: same as init. From an MCP client: start the server
  start             Start the MCP server over stdio
  login             Sign in through the browser and save a renewable session
  logout            Remove the saved session for this InfraCodebase instance
  enterprise        Show the enterprise you work in; \`enterprise use <slug>\` switches
  help              Show this help

Options:
  INFRACODEBASE_API_URL / --api-url <url>
        API endpoint. Defaults to https://infracodebase.com/api/v1.
  --client <ids>
        init only: comma-separated clients to set up without prompting.
        One or more of: ${clientsFor(process.platform)
          .map((client) => client.id)
          .join(", ")}
  --no-open
        Print the sign-in URL instead of opening a browser. When the server is
        started with it, the agent hands the user the link.
  INFRACODEBASE_TOKEN / --token <token>
        Personal access token. Use it where browser login can't work: cloud
        agents such as Devin, CI, and other machines without your browser.
  INFRACODEBASE_ENTERPRISE_ID
        Enterprise to work in when no enterprise_id is passed. Overrides the
        one chosen at sign-in. With a token, the sign-in choice is ignored, so
        set this unless the token reaches exactly one enterprise.

Docs: https://infracodebase.com/docs/developers/mcp`;
}
