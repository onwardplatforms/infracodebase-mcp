# @infracodebase/mcp

[![npm version](https://img.shields.io/npm/v/@infracodebase/mcp)](https://www.npmjs.com/package/@infracodebase/mcp)
[![node](https://img.shields.io/node/v/@infracodebase/mcp)](https://nodejs.org)
[![license](https://img.shields.io/npm/l/@infracodebase/mcp)](https://github.com/onwardplatforms/infracodebase-mcp/blob/main/LICENSE)

Give your AI coding agent access to [infracodebase](https://infracodebase.com) compliance, rulesets, and governance. This MCP server works with Claude Code, Claude Desktop, Grok Build (formerly Cursor), VS Code, Codex CLI, Devin, and any other MCP client that can launch a stdio server.

## Prerequisites

- [Node.js](https://nodejs.org) 20.12 or later
- An InfraCodebase account. Enterprise accounts may sign in through Microsoft Entra.

## Setup

### Automatic

```bash
npx -y @infracodebase/mcp@latest init
```

Signs you in through your browser and adds InfraCodebase to the MCP clients on your machine: Claude Code, Grok Build (formerly Cursor), VS Code, Claude Desktop, Devin Desktop, or Codex CLI. Safe to run again.

### Manual

**1. Authenticate.** You can skip this step: the first tool call that needs it opens your browser, then continues once you approve access. If it was relying on your saved enterprise or workspace, or approval takes longer than 45 seconds, it stops and your agent runs it again. To sign in ahead of time, or where nobody can:

- **CLI.** Opens your browser and saves a renewable session on this machine, so your client config stays free of secrets.

  ```bash
  npx -y @infracodebase/mcp@latest login
  ```

- **Personal Access Token.** [Create a token](https://infracodebase.com/settings/tokens), then add it to the server's environment in step 2: `"env": { "INFRACODEBASE_TOKEN": "<your-token>" }` in a JSON config, or `--env INFRACODEBASE_TOKEN=<your-token>` before the `--` for Claude Code and Codex CLI. Use a token where browser sign-in can't reach the machine, such as Devin in the cloud and CI. Choose **Read and write** if the agent should set up repos or request exceptions.

**2. Add the server to your client.**

Claude Code and Codex CLI:

```bash
claude mcp add infracodebase --scope user -- npx -y @infracodebase/mcp@latest
codex mcp add infracodebase -- npx -y @infracodebase/mcp@latest
```

Other clients take this entry in their MCP config file:

```json
{
  "mcpServers": {
    "infracodebase": {
      "command": "npx",
      "args": ["-y", "@infracodebase/mcp@latest"]
    }
  }
}
```

| Client | Config file |
| --- | --- |
| Grok Build (formerly Cursor) | `~/.cursor/mcp.json` |
| VS Code | User `mcp.json` (**MCP: Open User Configuration**); the key is `servers` and the entry adds `"type": "stdio"` |
| Claude Desktop | `claude_desktop_config.json` (**Settings → Developer → Edit Config**) |
| Devin Desktop | `~/.config/devin/mcp_config.json` (Windows: `%APPDATA%\devin\mcp_config.json`) |

<details>
<summary>Devin in the cloud</summary>

In **Customize → MCPs → Add custom MCP**:

| Field | Value |
| --- | --- |
| Transport | `STDIO` |
| Command | `npx` |
| Arguments | `-y` `@infracodebase/mcp@latest` |
| Environment Variables | `INFRACODEBASE_TOKEN` = your token, stored as a secret |

Devin's machine also needs Node.js. Add it to your organization blueprint under **Settings → Environment → Blueprints**:

```yaml
initialize:
  - name: Install Node.js
    uses: github.com/actions/setup-node@v4
    with:
      node-version: "20"
```

</details>

> [!NOTE]
> On Windows, MCP clients can't start `npx` directly. Use `"command": "cmd"` and put `"/c", "npx"` at the start of `args` (for Claude Code: `-- cmd /c npx -y …`). `init` does this for you.

Self-hosted? See [Self-hosted](#self-hosted). The full guide lives at [infracodebase.com/docs/developers/mcp](https://infracodebase.com/docs/developers/mcp).

## Concepts

A few terms show up throughout the tools.

- Enterprise. Your organization in infracodebase.
- Workspace. A single project, usually one per repo, with its own rules and compliance history.
- Ruleset. A named group of compliance rules that apply to a workspace.
- Evaluation. One compliance run against the code pushed to a workspace's linked branch.

## Tools

The server gives your agent 31 tools, grouped into eight areas. Your saved session is loaded and refreshed locally, so credentials never appear in tool arguments or MCP configuration. When in doubt, start with `get_workspace_context`. Called with no arguments it detects the repo from the client's workspace root or the directory the server was started in, and tells the agent everything it needs to know about that repo. Read-only tools are annotated as such, so clients that honor MCP annotations can run them without a permission prompt.

### Workspace

| Tool | What it does | Key inputs |
| --- | --- | --- |
| `list_enterprises` | Find the enterprises you can access. | (none) |
| `list_workspaces` | List the projects in an enterprise, and see which repo each one is linked to. One call returns at most 100; `truncated` says when there are more, and `slug` reaches one directly. | `enterprise_id`, `kinds?`, `slug?`, `limit?` |
| `get_workspace_context` | The best place to start. Tells you whether a repo is governed, which rules apply, its coding guidelines, and its latest compliance result. Auto-detects the repo when called with no arguments. For a repo no workspace governs yet, it still returns the enterprise's required rulesets, guidelines, and modules so the agent can draft against them. | `repo_url?` or `workspace_id?`, `iac_tool?`, `enterprise_id?`, `ruleset_ids?` |
| `get_build_rules` | For an unlinked repo, read the rules of the optional rulesets the agent picked from `available_rulesets` without reloading the whole context. | `enterprise_id`, `ruleset_ids?` |

### Rulesets

| Tool | What it does | Key inputs |
| --- | --- | --- |
| `list_workspace_rulesets` | See every ruleset that could apply to a workspace, including ones it has not turned on yet. | `workspace_id` |
| `get_ruleset_details` | Read the full text of every rule in a ruleset, including the ones that are turned off. `detail: summary` leaves out the rule bodies. | `workspace_id`, `ruleset_id`, `detail?` |

### Compliance

| Tool | What it does | Key inputs |
| --- | --- | --- |
| `get_compliance_evaluation` | Get the result of a compliance run. Shows the latest by default. | `workspace_id`, `ref?`, `branch?` |
| `trigger_compliance_evaluation` | Start a compliance run on the code you have already pushed to the linked branch. | `workspace_id`, `ref?`, `ruleset_id?`, `rule_id?`, `rule_ids?` |
| `list_compliance_findings` | See the pass or fail result for each rule in a run. Returns up to `limit` findings (default 100) and says when more exist. `detail: summary` leaves out the evidence text. | `workspace_id`, `ref?`, `status?`, `ruleset_id?`, `limit?`, `detail?` |
| `wait_for_compliance_evaluation` | Wait for a run to finish and return its result in one call. The waiting happens inside the tool, so the agent never polls. Capped at 25 minutes. | `workspace_id`, `ref?`, `branch?`, `max_wait_minutes?` |
| `get_compliance_eval_spec` | See the exact instructions the compliance checker follows. | `workspace_id` |

### Compliance exceptions

For failing rules the code can't or shouldn't fix. An exception is either a **risk acceptance** (a real violation someone accepts) or **not applicable** (the rule doesn't apply at this level, like a control set per subscription or tenant). Everyone requests by default, and a compliance approver reviews. Approvers can grant directly, but only when they explicitly ask to. Exception decisions are recorded under your name, so they need your own sign-in or personal access token. Enterprise access tokens can't make them.

| Tool | What it does | Key inputs |
| --- | --- | --- |
| `list_compliance_exceptions` | See active exceptions and requests waiting on an approver. | `workspace_id` |
| `submit_compliance_exceptions` | Request exceptions for a batch of rules, or grant them if you're an approver and say so. | `workspace_id`, `exceptions[]` (`rule_id`, `type`, `justification`, `expires_in_days?`), `grant?` |
| `approve_compliance_exception` | Approve a waiting request. Approvers only. Takes effect immediately. | `workspace_id`, `rule_id` |
| `reject_compliance_exception` | Reject a waiting request with a reason. Approvers only. | `workspace_id`, `rule_id`, `reason` |
| `revoke_compliance_exception` | End an exception so the rule is enforced again. Approvers only. | `workspace_id`, `rule_id` |

### Enterprise resources

| Tool | What it does | Key inputs |
| --- | --- | --- |
| `list_enterprise_resources` | See the rulesets, MCP servers, and workflows an enterprise offers. | `enterprise_id` |
| `list_modules` | See the approved, reusable infrastructure modules, with their source and version. | `enterprise_id` |
| `list_workspace_modules` | Read stored default-branch module references, versions, freshness, locations and scan metadata. No scan is started. | `workspace_id`, `enterprise_id?`, `status?`, `query?`, `limit?`, `cursor?` |
| `list_module_consumers` | See accessible workspaces that reference an approved module, with versions, locations and scan metadata. | `module_id`, `enterprise_id?`, `status?`, `query?`, `limit?`, `cursor?` |

Module inventory tools return one call site per result, including local sources. Local sources have no independent version pin. Follow `next_cursor` until it is null, even if a filtered page is empty. Missing, stale or incomplete scans are not proof that no references exist. The consumer view covers observed, accessible workspaces, not every repository. Latest stable is not a compatibility verdict. These reads never run compliance, install dependencies, refresh scans or start upgrades.

### Setup

The two-call path for a repo that comes back `unlinked`. Drafting does not wait on it, since the unlinked answer already carries the enterprise's rules, but pushes are not checked until the repo is linked. The plan is read-only and lists the decisions that are yours; the apply step runs only after you confirm.

When the repository does not exist yet (an empty directory, or a remote nobody can see), the plan lists the connected accounts it could live under. Repositories are only ever created as you, with your own connected account, never with the enterprise connection. On GitHub, once your account is connected, `setup_workspace` creates the repository and links it in one go and hands back the clone URL. On GitLab, Azure DevOps, and Bitbucket the plan tells the agent to have you create it with your own credentials first (it names the CLI command where the provider has one; Bitbucket gets web UI or REST instructions) and to link it afterwards, until those providers get a personal connect flow.

| Tool | What it does | Key inputs |
| --- | --- | --- |
| `plan_workspace_setup` | Finds the enterprise and connection that can see the repo, checks for an existing workspace, and proposes a workspace, branch, and rulesets (required ones pre-selected). For a repo that does not exist yet, lists the connected accounts it could be created under and whether infracodebase can create it there as you. Makes no changes. | `repo_url?`, `enterprise_id?`, `connection_id?`, `repo_name?` |
| `setup_workspace` | Applies a confirmed plan: creates and links the workspace (or links an existing unlinked one), attaches rulesets, and reloads the context so the agent can write against the rules right away. With `create_repo`, first creates the repository on the connection's provider with your own connected account (GitHub today). | `enterprise_id`, `connection_id`, `repo_path` + `branch` or `create_repo` + `repo_name`, `workspace_name?` or `existing_workspace_id?`, `ruleset_ids?` |

### Version control and manual setup

| Tool | What it does | Key inputs |
| --- | --- | --- |
| `list_vcs_connections` | See the version-control connections (GitHub, GitLab, ...) an enterprise has, each saying whether you can create a repository through it. | `enterprise_id`, `provider?` |
| `list_vcs_repos` | See the repos a version-control connection can reach. | `enterprise_id`, `connection_id`, `search?` |
| `create_workspace` | Create a workspace, and optionally attach rules and link a repo. | `enterprise_id`, `name`, resource and repo fields (optional) |
| `link_workspace_to_repo` | Connect a workspace to a repo (any provider) so every push gets checked. | `workspace_id`, `connection_id`, `repo_path`, `branch` |
| `update_workspace_resources` | Attach or detach rulesets, MCP servers, or workflows on a workspace. | `workspace_id`, add and remove id lists |

### Workflows

A workflow is a procedure your team runs the same way every time. An agent in infracodebase Work does its steps, a rule or policy checks each result, and people approve where a person must sign off. Your agent can find one, start it, read how it went, and once what a failed run found is fixed, re-run it as the next attempt; infracodebase carries out the run, so it keeps going after the call returns and shows up in the app like any other run. Approvals happen in the app, by someone with permission to approve: no tool here can approve a step.

| Tool | What it does | Key inputs |
| --- | --- | --- |
| `list_workflows` | See the workflows a workspace can start, with each one's inputs and steps: how each step is checked, which connections it uses, and when each path of a decision is taken. | `workspace_id` |
| `start_workflow` | Start a workflow with its inputs. Returns the run, a link to share, and the request ID that makes a retry safe. | `workspace_id`, `slug`, `inputs`, `request_id`, `external_reference?` |
| `get_workflow_run` | Read a run: the current step, what it's waiting for, and its verified result once it finishes. | `workspace_id`, `run_id` |
| `rerun_workflow` | Start a finished run again as its next attempt, once what it found is fixed. Every step runs again on the current code; `attempt`, `retry_of` and `retried_by` link the attempts. | `workspace_id`, `run_id`, `request_id`, `note?` |

Most workspace-scoped tools also take an optional `enterprise_id`. It lets the server skip an extra lookup, and you can leave it out.

## Try it

Once connected, prompts like these work well.

- Is this repo governed by infracodebase, and which rulesets apply?
- Set this repo up in infracodebase.
- Run a compliance evaluation on the branch I just pushed.
- Show the failing findings from the latest evaluation.
- Create a workspace for this repo and link it to the main branch.

## Self-hosted

Pass your instance's API URL to `init`. It signs you in to that instance and writes the same URL into every client it sets up, so the two always match.

```bash
npx -y @infracodebase/mcp@latest init --api-url https://infra.your-company.com/api/v1
```

No public npm access? Run it from a clone instead. Build it, then point your client at `node /abs/path/to/dist/index.js --api-url https://infra.your-company.com/api/v1`.

```bash
git clone https://github.com/onwardplatforms/infracodebase-mcp.git
cd infracodebase-mcp && npm install && npm run build
```

## Configuration

Browser login stores OAuth credentials in `~/.config/infracodebase/credentials.json` (or under `XDG_CONFIG_HOME`) with mode `0600`. Sessions are scoped per InfraCodebase instance and refresh automatically. Active sessions remain signed in; you sign in again after 90 days without a successful refresh or when access is revoked. Temporary network or service failures are retried and do not remove the saved login. Your MCP client only needs the command; self-hosted clients also provide their API URL. The server talks to your client over stdio.

| Flag              | Env var                 | Default                            |
| ----------------- | ----------------------- | ---------------------------------- |
| `--api-url=<url>` | `INFRACODEBASE_API_URL` | `https://infracodebase.com/api/v1` |

Where browser login can't work, such as cloud agents, CI, and other machines without your browser, set `INFRACODEBASE_TOKEN` (or `--token`) to a personal access token. When it is set, it takes precedence over a saved login.

`init` then offers to connect your own version control account for each provider the enterprise uses that you haven't connected yet. On GitHub, that's what lets your repository permissions give you access to workspaces. On Azure DevOps, it lets infracodebase create repositories as you. If you've authorized it before and are signed in to GitHub in the browser, it completes without a prompt. You can skip it, and press Enter to stop waiting for the browser.

Signing in also chooses the enterprise you work in: automatically when you belong to one, with one question when you belong to several. It is saved per instance in `settings.json` next to the credentials. Read tools such as `list_workspaces` and `list_vcs_connections` use it when no `enterprise_id` is passed, and the agent drafts for it on an unlinked repo. Tools that create anything still need an explicit `enterprise_id`. Switch with `infracodebase enterprise use <slug>`, or set `INFRACODEBASE_ENTERPRISE_ID` (useful with a token).

## Fleet analytics

At startup, the package reads the analytics policy from its configured Infracodebase API. When the deployment enables collection, the MCP process sends batched call metadata to that same API for adoption and reliability reporting. The batch includes method and registered tool names, timing, failure categories, and a trace ID when available. It excludes tool arguments, results, and credentials from the event body. Set `INFRACODEBASE_MCP_ANALYTICS` to `0`, `false`, `off`, or `no` in the MCP client environment to turn off fleet analytics.

## OpenTelemetry

Telemetry export is off by default. Add these values to the MCP client's `env` block to send metrics and traces to an OpenTelemetry collector.

```json
"INFRACODEBASE_OTEL_ENABLED": "1",
"OTEL_EXPORTER_OTLP_ENDPOINT": "http://127.0.0.1:4318"
```

When tracing is enabled, the MCP process can add a `traceparent` header to Infracodebase REST requests even if fleet analytics is disabled. The collector needs an OTLP HTTP/JSON receiver. You can also set `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` and `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` to full signal URLs. The standard `OTEL_EXPORTER_OTLP_HEADERS` setting can supply collector credentials.

- Use the count and percentiles of `mcp.server.operation.duration` to track throughput and latency by MCP method and registered tool. Filter `mcp.method.name` to `tools/call` for tool usage. Use `infracodebase.failure.kind` to distinguish invalid arguments, unknown tools, upstream failures, cancellations, and connection loss.
- Use `http.client.request.duration` for upstream latency, status, and failure categories by route template. HTTP spans appear under the MCP operation that triggered them. `infracodebase.mcp.preflight.duration` tracks startup API verification separately from the MCP handshake.
- `infracodebase.mcp.transport.errors` counts stdio read or decode errors. The MCP host can see launch failures and client timeouts that never reach the server.

The export contains operation names, registered tool names, route templates, timing, versions, and outcome categories. It excludes tool arguments and results, raw API errors and URLs, and the Infracodebase token. Telemetry uses the collector connection while stdout carries MCP messages.

## Troubleshooting

- Missing or expired session. The next tool call opens your browser to sign in. If you cancelled or it timed out, ask your agent to try signing in again; it won't reopen the browser on its own.
- Browser on another computer (SSH, a dev container, a remote editor). Your agent gives you a sign-in link instead. After you approve access, your browser ends on a `http://127.0.0.1` page that won't load. Copy that page's full address back to your agent to finish. Add `--no-open` to the server's arguments to always get the link.
- To sign in from a terminal instead, run `npx -y @infracodebase/mcp@latest init` (or `login`). In Devin or another cloud agent, use a token instead; see [manual setup](#manual).
- `npx: command not found`, or the server never starts. Node.js 20.12 or newer isn't installed where the server runs. Install it and restart your client. For Devin, add Node to the organization blueprint. If a client can't find `npx` even though it's installed (common with `nvm`), set the command to the full path from `which npx` (macOS and Linux) or `where npx` (Windows).
- TLS errors against a self-hosted instance. If your instance uses a private certificate authority, set `NODE_EXTRA_CA_CERTS` to the path of your root certificate.
- `get_workspace_context` returns `unlinked`. No workspace governs the repo yet, so pushes are not checked. The agent can still draft: the answer carries the enterprise's required rulesets, coding guidelines, and modules (`can_generate` says whether it is complete, and `selection_required` asks the agent to pick optional rulesets first). To get pushes checked, ask the agent to set the repo up: `plan_workspace_setup` finds the right enterprise and connection, proposes a workspace and rulesets, and lists the decisions that are yours. Once you confirm, `setup_workspace` creates and links the workspace and reloads the rules. On a self-hosted instance that predates drafting context, `unlinked` comes back without rules and the agent waits for setup, as before.
- `get_workspace_context` returns `no_access`. A workspace governs the repo but you can't see it yet. When `connect_url` is present, connecting your own GitHub account there gives you access through your repository permissions (`init` offers this too). Otherwise ask an enterprise admin to add you. Don't set the repo up again.
- `get_workspace_context` returns `needs_enterprise`. You belong to several enterprises, the repo is not linked, and no enterprise is chosen. Run `npx -y @infracodebase/mcp@latest enterprise use <slug>` (or let the agent ask and pass `enterprise_id`).

## CLI

Use the `npx` form, or `infracodebase` and `infracodebase-mcp` if you installed it globally. Run with no command in a terminal, the CLI starts `init`. Launched by an MCP client, it starts the server.

```bash
npx -y @infracodebase/mcp@latest init     # Sign in and set up your MCP clients
npx -y @infracodebase/mcp@latest start    # Start the server over stdio
npx -y @infracodebase/mcp@latest login    # Sign in and save a renewable session
npx -y @infracodebase/mcp@latest logout   # Revoke and remove the saved session
npx -y @infracodebase/mcp@latest enterprise            # Show the enterprise you work in
npx -y @infracodebase/mcp@latest enterprise use <slug> # Switch to another one
npx -y @infracodebase/mcp@latest help     # Print full usage
```

For scripted setup, skip the picker with `--client`, for example `init --client claude-code,cursor`.

## Development

```bash
npm install
npm run build
npm run test:run   # unit tests (Vitest)
npm run smoke      # stdio, local REST fixture, and OTLP export
```

For a live agent evaluation, run `npm run eval:mcp` with Claude Code and a valid `ANTHROPIC_API_KEY`, or run `npm run eval:mcp -- codex` with a signed-in Codex CLI. Both report tool calls, failures, elapsed time, and token usage for ruleset lookup and workspace setup. They use a local synthetic fixture for MCP operations. The Claude Code run caps its model budget at $0.50 per task.

See [CONTRIBUTING.md](https://github.com/onwardplatforms/infracodebase-mcp/blob/main/CONTRIBUTING.md) for the full guide. MIT licensed.

## Releases

Versions publish to npm automatically. Each release is tagged `vX.Y.Z` with notes generated from the changes in that release. Browse the full changelog on the [GitHub Releases page](https://github.com/onwardplatforms/infracodebase-mcp/releases).


### Scheduled health probes

The repository workflow tests the latest published package by default to catch broken releases. Set `MCP_PROBE_PACKAGE_VERSION` for each deployment to check the version customers pin. Use a dedicated enterprise access token with workspace read permissions scoped to the linked test workspace. Store it as `MCP_PROBE_TOKEN` in that deployment's GitHub environment and configure the token's record ID on its API. Rotate this credential independently of user credentials.

### Evaluate governance workflows

The model comparison uses the paired app revision in `scripts/governance-app-revision`, a migrated local PostgreSQL database and the built MCP entry points from this checkout and main. Each trial creates a separate enterprise. The model sees only the normal MCP tools and its assigned identity. The verifier checks the HTTP calls and reads back the result of state-changing tasks. Held-out tasks are reported separately.

With Claude Code and Codex CLI signed in, run these commands from this repository. Set `DATABASE_URL` to the disposable database and configure the app's local encryption key in its usual development environment.

```sh
npm run build
APP_CHECKOUT=../infracodebase \
  BASELINE_MCP_ENTRY=../mcp-main/dist/index.js \
  EVAL_REPORT=/tmp/governance-trials.jsonl \
  node scripts/eval-governance.mjs
```

For a short check, set `EVAL_TASKS=payments-east_release_evidence`, `EVAL_REPETITIONS=1` and `EVAL_HOSTS=claude` or `codex`. The full comparison runs both hosts three times per task on each revision. The private app's paired PR pins the public MCP commit and runs the same comparison with Sonnet and Haiku. For an MCP-only change, the public workflow can dispatch the MCP commit to private CI with `GOVERNANCE_DISPATCH_TOKEN`. Without that credential, start the private workflow with its `mcp_sha` input. The public workflow never checks out the private app. Trial reports contain counters, timings and outcomes. They omit prompts, answers and credentials.
