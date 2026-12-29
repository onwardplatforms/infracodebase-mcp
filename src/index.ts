#!/usr/bin/env node

/**
 * CLI entry point for @infracodebase/mcp
 *
 * Usage:
 *   infracodebase            In a terminal: same as `init`. Launched by an MCP
 *                            client (stdio piped): start the MCP server
 *   infracodebase init       Sign in and set up your MCP clients
 *   infracodebase start      Always start the MCP server
 *   infracodebase login      Sign in through the browser
 *   infracodebase logout     Remove the saved session for this instance
 *   infracodebase enterprise Show or switch (`use <slug>`) the enterprise you work in
 *   infracodebase help       Show usage
 *
 * Browser login is the default. Environment variables and flags are optional:
 *   INFRACODEBASE_API_URL  / --api-url=<url>     (optional; defaults to SaaS)
 *   INFRACODEBASE_TOKEN    / --token=<token>     (cloud agents and automation)
 */

import { DEFAULT_API_URL, loadConfig, type ConfigOverrides } from "./config.js";
import { InfracodebaseClient } from "./client.js";
import { startServer } from "./server.js";
import { buildUsage } from "./cli/usage.js";
import { createStoredOAuthTokenProvider, login, logout } from "./oauth.js";
import { saveEnterprise } from "./settings.js";
import { askEnterprise, runInit } from "./setup/init.js";
import { runEnterpriseCommand } from "./cli/enterprise.js";
import { enterpriseLabel, settleEnterprise } from "./enterprise-choice.js";

/** Read `--name=value` or `--name value` from argv, returning undefined if absent. */
function readFlag(argv: string[], name: string): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === `--${name}`) return argv[i + 1];
    if (arg.startsWith(`--${name}=`)) return arg.slice(name.length + 3);
  }
  return undefined;
}

/** Arguments that are not flags or a value-taking flag's value. */
function positionalArgs(args: string[]): string[] {
  const valued = new Set(["--api-url", "--token", "--client"]);
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (valued.has(args[i])) i++;
    else if (!args[i].startsWith("--")) out.push(args[i]);
  }
  return out;
}

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0] && !argv[0].startsWith("-") ? argv[0] : undefined;

  // Help is also accepted as a flag (--help / -h), not just a command.
  if (command === "help" || argv.includes("--help") || argv.includes("-h")) {
    console.log(buildUsage());
    return;
  }

  const overrides: ConfigOverrides = {
    token: readFlag(argv, "token"),
    apiUrl: readFlag(argv, "api-url"),
  };

  // MCP clients always launch the server with piped stdio, so a bare command
  // typed into a terminal is a person who wants to get set up.
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const effectiveCommand =
    command === undefined && interactive && !overrides.token ? "init" : command;
  const noOpen = argv.includes("--no-open");

  try {
    switch (effectiveCommand) {
      case undefined:
      case "start": {
        const config = loadConfig(overrides);
        await startServer(config, { noOpen });
        return;
      }

      case "init": {
        const config = loadConfig({ apiUrl: overrides.apiUrl });
        const clientFlag = readFlag(argv, "client");
        await runInit({
          apiUrl: config.apiUrl,
          noOpen,
          clientIds: clientFlag
            ?.split(",")
            .map((id) => id.trim())
            .filter(Boolean),
        });
        return;
      }

      case "login": {
        const config = loadConfig({ apiUrl: overrides.apiUrl });
        await login(config.apiUrl, {
          onAuthorizationUrl: (url) => console.error(`Open this URL to continue:\n${url}`),
          openBrowser: noOpen ? async () => undefined : undefined,
        });
        const client = new InfracodebaseClient({
          baseUrl: config.apiUrl,
          getAccessToken: createStoredOAuthTokenProvider(config.apiUrl),
          authKind: "oauth",
        });
        const me = await client.verifyToken();
        console.error(`Signed in${me.email ? ` as ${me.email}` : ""}.`);
        const choice = await settleEnterprise({
          apiUrl: config.apiUrl,
          client,
          ask: interactive ? askEnterprise : undefined,
        });
        if (choice.kind === "only" || choice.kind === "chosen" || choice.kind === "kept") {
          console.error(`Working in ${enterpriseLabel(choice.enterprise)}.`);
        } else if (choice.kind === "undecided") {
          console.error(
            `You belong to ${choice.count} enterprises. Choose one with: infracodebase enterprise use <slug>`
          );
        } else if (choice.kind === "unavailable") {
          console.error(
            `Couldn't list your enterprises (${choice.error}). Choose one later with: infracodebase enterprise use <slug>`
          );
        }
        if (process.env.INFRACODEBASE_TOKEN) {
          console.error(
            "Warning: INFRACODEBASE_TOKEN is still set and overrides this login. Remove it from your MCP client configuration to use browser login."
          );
        }
        return;
      }

      case "logout": {
        const config = loadConfig({ apiUrl: overrides.apiUrl });
        const removed = await logout(config.apiUrl);
        // The saved enterprise was chosen by whoever signed in; don't let it
        // outlive their session.
        await saveEnterprise(config.apiUrl, null).catch(() => undefined);
        const host = new URL(config.apiUrl).host;
        const signIn = `npx -y @infracodebase/mcp@latest login${
          config.apiUrl === DEFAULT_API_URL ? "" : ` --api-url ${config.apiUrl}`
        }`;
        console.error(
          removed
            ? `Signed out of ${host}. Your MCP clients can't reach InfraCodebase until you sign in again.`
            : `You weren't signed in to ${host} on this computer, so nothing changed.`
        );
        console.error(`\nTo sign in, run:\n  ${signIn}`);
        if (process.env.INFRACODEBASE_TOKEN) {
          console.error(
            "\nINFRACODEBASE_TOKEN is still set in this shell. Any MCP client that uses it stays signed in until you remove it."
          );
        }
        return;
      }

      case "enterprise": {
        await runEnterpriseCommand(positionalArgs(argv.slice(1)), loadConfig(overrides));
        return;
      }

      default:
        console.error(`Unknown command: ${command}\n`);
        console.error(buildUsage());
        process.exit(1);
    }
  } catch (error) {
    console.error("Error:", error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

main();
