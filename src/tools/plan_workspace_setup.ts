import { savePlan } from "../setup-plans.js";
import { ApiError, type InfracodebaseClient } from "../client.js";
import { NoRemoteError } from "../repo-detect.js";
import type { ToolDef } from "./helpers.js";

/**
 * One read-only call that replaces the five lookups an agent used to chain
 * (list_enterprises, list_vcs_connections, list_vcs_repos, list_workspaces,
 * list_enterprise_resources) before it could set a repo up. It resolves the
 * repo, searches every enterprise's connections for it, and returns either a
 * `proposed` plan with the decisions the user still owns, or a status saying
 * what blocked it. It never writes: `setup_workspace` applies the plan once
 * the user has confirmed.
 *
 * When the repo does not exist yet (no git remote, or no connection can see
 * it) the answer lists the connected accounts it could be created under, and
 * for each one whether infracodebase can create it there as the user
 * (`setup_workspace` with `create_repo`) or whether the user must create it
 * with their own provider credentials first. A repository is never created
 * with the enterprise connection: that credential is broader than any one
 * member, so it would let a person create what the provider refuses them.
 */

interface Enterprise {
  id: string;
  name?: string;
  slug?: string;
}
/**
 * The API's `repository_creation` values this version understands. A value
 * outside this list comes from a newer server and is reported as such rather
 * than guessed at; an absent value comes from an older server.
 */
const CREATION_STATUSES = [
  "available",
  "connect_personal_account",
  "personal_account_mismatch",
  "insufficient_scope",
  "not_permitted",
  "unsupported_provider",
  "user_context_required",
] as const;
type CreationStatus = (typeof CREATION_STATUSES)[number];
const isCreationStatus = (value: unknown): value is CreationStatus =>
  typeof value === "string" && (CREATION_STATUSES as readonly string[]).includes(value);
/** Why creation through infracodebase is off the table for a target that is not `available`. */
type BlockedReason = Exclude<CreationStatus, "available"> | "server_too_old" | "unknown_status";
interface Connection {
  id: string;
  provider?: string;
  host?: string;
  account?: string;
  account_type?: string | null;
  /** Absent on a server that predates repository creation through the API. */
  repository_creation?: string;
  allowed_visibilities?: string[];
  /** Where the user connects their own account; absent on older servers. */
  connect_url?: string | null;
}
interface VcsRepo {
  path: string;
  name?: string;
  default_branch?: string;
  web_url?: string;
}
interface Resource {
  id: string;
  name?: string;
  description?: string | null;
  required?: boolean;
  /** Published rules. Zero while every rule is still in review. */
  rule_count?: number;
  /** Changes waiting on an approver, with whether this person can approve them. */
  pending_review?: Record<string, unknown>;
}
interface WorkspaceRow {
  id: string;
  name?: string;
  slug?: string;
  description?: string | null;
  linked_repository?: { owner?: string; name?: string } | null;
}
interface ContextResponse {
  status: string;
  owner?: string;
  name?: string;
  message?: string;
  workspace?: unknown;
  candidates?: unknown;
}
interface Match {
  enterprise: Enterprise;
  connection: Connection;
  repo: VcsRepo;
}
interface TargetBase {
  enterprise_id: string;
  enterprise?: string;
  connection_id: string;
  provider?: string;
  host?: string;
  account?: string;
  project?: string;
  account_type?: string | null;
  allowed_visibilities: string[];
}
/**
 * A connected account the repository could live under. The status and the
 * instruction are one fact seen two ways, so the type ties them: only an
 * `available` target routes to setup_workspace, every other one to the
 * provider.
 */
type Target = TargetBase &
  (
    | { repository_creation: "available"; create: { how: "setup_workspace"; instructions: string } }
    | {
        repository_creation: BlockedReason;
        create: { how: "provider"; command?: string; instructions: string };
      }
  );
interface Decision {
  decision:
    | "workspace"
    | "rulesets"
    | "branch"
    | "target"
    | "repository_name"
    | "project"
    | "visibility";
  question: string;
  options: unknown[];
}

const rows = <T>(res: unknown): T[] => (res as { data?: T[] } | undefined)?.data ?? [];
const sameIgnoringCase = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const PROVIDER_LABELS: Record<string, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  "azure-devops": "Azure DevOps",
  bitbucket: "Bitbucket",
};
const providerLabel = (provider?: string) =>
  (provider && PROVIDER_LABELS[provider]) || provider || "the provider";

/**
 * The command that creates the repository under `account` with the user's
 * own provider credentials, for the providers that have a CLI. Bitbucket has
 * no first-party CLI, so it gets prose instead of a command.
 */
function localCreateCommand(provider: string | undefined, account: string, name: string) {
  switch (provider) {
    case "github":
      return `gh repo create ${account}/${name} --private`;
    case "gitlab":
      return `glab repo create ${account}/${name} --private`;
    case "azure-devops": {
      const [org, project] = account.split("/");
      return `az repos create --name ${name} --organization https://dev.azure.com/${org} --project ${project ?? "<project>"}`;
    }
    default:
      return undefined;
  }
}

const PUSH_THEN_PLAN_AGAIN =
  "push an initial commit, then call plan_workspace_setup again with repo_url set to the new repository.";

/** What the agent should do to get a repository under this connection. */
function creationGuidance(
  enterprise: Enterprise,
  connection: Connection,
  status: "available" | BlockedReason,
  name: string,
  project?: string
): Target["create"] {
  const label = providerLabel(connection.provider);
  const account = connection.account ?? "the connected account";
  const command = localCreateCommand(connection.provider, connection.account ?? "<account>", name);
  const locally = command
    ? `create it with the user's own ${label} credentials (${command}), ${PUSH_THEN_PLAN_AGAIN}`
    : `create it under ${account} in ${label} with the user's own credentials (web UI or REST API; there is no first-party CLI), ${PUSH_THEN_PLAN_AGAIN}`;
  const provider = (instructions: string): Target["create"] => ({
    how: "provider",
    command,
    instructions,
  });
  switch (status) {
    case "available":
      return {
        how: "setup_workspace",
        instructions:
          `infracodebase can create this repository on ${label} under ${account} with the user's own connected account. ` +
          `Call setup_workspace with create_repo true, repo_name "${name}", enterprise_id ${enterprise.id}, ` +
          `connection_id ${connection.id}, and either workspace_name + ruleset_ids or existing_workspace_id.` +
          (connection.provider === "azure-devops"
            ? project
              ? ` This connection creates repositories in the Azure DevOps project "${project}". Confirm this destination with the user.`
              : " Ask which Azure DevOps project to use and pass its name as project."
            : ""),
      };
    case "connect_personal_account":
      return provider(
        `infracodebase can create this repository on ${label} under ${account}, but only with the user's own ` +
          `${label} account, which they have not connected. Tell them: connect it ` +
          (connection.connect_url
            ? `at ${connection.connect_url} `
            : "in infracodebase under Settings → Connections ") +
          `and call plan_workspace_setup again, or ${locally}`
      );
    case "personal_account_mismatch":
      return provider(
        `${account} is a personal ${label} account, and the user is connected as a different account, so a ` +
          `repository created as them would land under their own account, not ${account}. Tell them: pick an ` +
          `organization connection, or ${locally}`
      );
    case "insufficient_scope":
      return provider(
        `This token is read-only; creating a repository needs a "Read and write" token. Ask the user for one ` +
          `(infracodebase Settings → Personal Access Tokens) and call plan_workspace_setup again, or ${locally}`
      );
    case "not_permitted":
      return provider(
        `The user may not create repositories in enterprise ${enterprise.name ?? enterprise.id} ` +
          `(the integrations permission). Ask an enterprise admin to grant it, or ${locally}`
      );
    case "user_context_required":
      return provider(
        `This token is an enterprise access token, which has no person to create a repository as. ` +
          `Use a personal token, or ${locally}`
      );
    case "server_too_old":
      return provider(
        `This infracodebase server does not support creating repositories through the API (its ` +
          `connections carry no repository_creation field); an upgrade would. Tell the user to ${locally}`
      );
    case "unknown_status":
      return provider(
        `The server reported a repository_creation status this MCP does not know ` +
          `("${connection.repository_creation}"); an update of @infracodebase/mcp would. Tell the user to ${locally}`
      );
    default:
      return provider(
        `infracodebase cannot create repositories on ${label} as the user yet, and it never creates ` +
          `them with the enterprise connection. Tell the user to ${locally}`
      );
  }
}

function toTarget(enterprise: Enterprise, connection: Connection, name: string): Target {
  const reported = connection.repository_creation;
  const status: "available" | BlockedReason =
    reported === undefined
      ? "server_too_old"
      : isCreationStatus(reported)
        ? reported
        : "unknown_status";
  if (status !== "available" && status !== reported) {
    console.error(
      `[infracodebase-mcp] connection ${connection.id}: repository_creation ${reported === undefined ? "missing" : `"${reported}"`} (${status})`
    );
  }
  const project = connection.provider === "azure-devops" ? connection.account?.split("/")[1] : undefined;
  const base: TargetBase = {
    enterprise_id: enterprise.id,
    enterprise: enterprise.name,
    connection_id: connection.id,
    provider: connection.provider,
    host: connection.host,
    account: connection.account,
    account_type: connection.account_type,
    allowed_visibilities: connection.allowed_visibilities ?? ["private"],
    ...(project ? { project } : {}),
  };
  const create = creationGuidance(enterprise, connection, status, name, project);
  return create.how === "setup_workspace"
    ? { ...base, repository_creation: "available", create }
    : { ...base, repository_creation: status as BlockedReason, create };
}

const summarizeResource = (r: Resource) => ({
  id: r.id,
  name: r.name,
  description: r.description,
  ...(r.rule_count === undefined ? {} : { rule_count: r.rule_count }),
  ...(r.pending_review ? { pending_review: r.pending_review } : {}),
});

/** Said with the ruleset choice when a ruleset on offer has changes waiting on an approver. */
export const PENDING_RULESETS_NOTE =
  " Some have changes in review that are not live yet (pending_review). Say so beside each " +
  "one before the user chooses.";

/** Said when rulesets are held back from the choice because nothing in them is published. */
export const AWAITING_REVIEW_NOTE =
  "These rulesets have no published rules: everything in them is waiting on an approver, so " +
  "they are not offered and must not be passed in ruleset_ids. Tell the user they exist, how " +
  "many rules are waiting, and from each pending_review whether they can approve and where. " +
  "Once a review is approved the ruleset can be attached to the workspace.";

/** A ruleset with nothing to enforce until its first review is approved. */
const awaitsFirstReview = (r: Resource) => r.rule_count === 0 && Boolean(r.pending_review);

type RulesetParts = { required: Resource[]; optional: Resource[]; awaiting: Resource[] };

/** The plan's ruleset section: what is included, what can be chosen, and what is held back. */
function rulesetSection(parts: RulesetParts) {
  return {
    required: parts.required.map(summarizeResource),
    optional: parts.optional.map(summarizeResource),
    ...(parts.awaiting.length
      ? {
          awaiting_review: parts.awaiting.map(summarizeResource),
          awaiting_review_note: AWAITING_REVIEW_NOTE,
        }
      : {}),
  };
}

/** The enterprise facts every plan needs: its rulesets and its unlinked workspaces. */
async function enterprisePlanParts(client: InfracodebaseClient, enterpriseId: string) {
  const [workspaces, resources] = await Promise.all([
    client.listWorkspaces(enterpriseId, ["STANDARD", "TEMPLATE", "MODULE"]),
    client.listEnterpriseResources(enterpriseId),
  ]);
  const workspaceRows = rows<WorkspaceRow>(workspaces);
  const rulesets = (resources as { rulesets?: Resource[] } | undefined)?.rulesets ?? [];
  return {
    workspaceRows,
    unlinkedWorkspaces: workspaceRows
      .filter((w) => !w.linked_repository)
      .map(({ id, name, slug, description }) => ({ id, name, slug, description }))
      .slice(0, 10),
    required: rulesets.filter((r) => r.required),
    optional: rulesets.filter((r) => !r.required && !awaitsFirstReview(r)),
    awaiting: rulesets.filter((r) => !r.required && awaitsFirstReview(r)),
  };
}

function workspaceDecision(name: string, path: string, unlinked: unknown[]): Decision {
  return {
    decision: "workspace",
    question: `Create a new workspace "${name}" for ${path}, or link the repo to an existing workspace?`,
    options: [
      "create_workspace",
      ...(unlinked.length ? ["link_existing (see existing_unlinked_workspaces)"] : []),
    ],
  };
}

function rulesetsDecision(optional: Resource[]): Decision | null {
  if (!optional.length) return null;
  return {
    decision: "rulesets",
    question:
      "Which optional rulesets should apply? Required rulesets are already included." +
      (optional.some((r) => r.pending_review) ? PENDING_RULESETS_NOTE : ""),
    options: optional.map((r) => r.id),
  };
}

/**
 * The answer when the repository does not exist yet: every connected account
 * it could live under, and the plan when exactly one is chosen and
 * infracodebase can create there as the user. With `owner` (the remote names
 * a repository nobody can see), only accounts matching that owner qualify:
 * creating under another account would make a second repository, not the
 * one the remote points at.
 */
async function missingRepoPlan(
  client: InfracodebaseClient,
  args: {
    status: "no_remote" | "repo_not_found";
    repo: Record<string, unknown>;
    repoName: string | undefined;
    owner?: string;
    scope: Array<{ enterprise: Enterprise; connections: Connection[] }>;
    extra?: Record<string, unknown>;
  }
) {
  const { status, repo, repoName, owner, scope, extra } = args;
  const name = repoName ?? "<name>";
  const allTargets = scope.flatMap(({ enterprise, connections }) =>
    connections.map((c) => toTarget(enterprise, c, name))
  );
  const targets = owner
    ? allTargets.filter((t) => t.account && sameIgnoringCase(t.account, owner))
    : allTargets;
  const base = { status, repo, ...extra, targets };
  const why =
    status === "no_remote"
      ? "This directory has no git remote, so a repository has to be created first."
      : "No version-control connection can see this repository, so it may not exist yet (or the connection lacks access to it: check `similar`).";

  if (targets.length === 0) {
    if (owner && allTargets.length > 0) {
      return {
        ...base,
        other_targets: allTargets,
        next:
          `${why} None of the connected accounts is ${owner}, the owner the remote names, so creating through ` +
          `any of them would make a different repository (for example ${allTargets[0].account}/${name}), not ` +
          `${owner}/${name}. Ask the user: either create ${owner}/${name} with their own credentials ` +
          `(${localCreateCommand(allTargets[0].provider, owner, name) ?? "in the provider"}), ${PUSH_THEN_PLAN_AGAIN} ` +
          "Or, if the repository should live under one of the connected accounts instead, have them remove the " +
          "stale remote (`git remote remove origin`) and call plan_workspace_setup again without repo_url.",
      };
    }
    return {
      ...base,
      next:
        `${why} No version-control connection is available to create it under. Ask an enterprise admin ` +
        "to connect a provider in Settings → Version control, or create the repository in the provider, " +
        PUSH_THEN_PLAN_AGAIN,
    };
  }

  if (targets.length > 1) {
    return {
      ...base,
      decisions_needed: [
        {
          decision: "target",
          question: `Where should ${repoName ? `the repository "${repoName}"` : "the new repository"} live?`,
          options: targets.map((t) => ({
            enterprise_id: t.enterprise_id,
            enterprise: t.enterprise,
            connection_id: t.connection_id,
            provider: t.provider,
            account: t.account,
            repository_creation: t.repository_creation,
          })),
        } satisfies Decision,
      ],
      next:
        `${why} Ask the user which connected account it should live under (a target whose ` +
        "repository_creation is `available` is one infracodebase can create itself, as the user). Then call " +
        "plan_workspace_setup again with that enterprise_id and connection_id, plus repo_name.",
    };
  }

  const [target] = targets;
  if (target.repository_creation !== "available") {
    return { ...base, target, next: `${why} ${target.create.instructions}` };
  }

  const enterprise = scope.find((s) => s.enterprise.id === target.enterprise_id)!.enterprise;
  const parts = await enterprisePlanParts(client, enterprise.id);
  const visibility = target.allowed_visibilities[0] ?? "private";
  const needsProject = target.provider === "azure-devops" && !target.project;
  const path = `${target.account ?? "<account>"}${needsProject ? "/<project>" : ""}/${name}`;
  const decisions: Decision[] = [];
  if (!repoName) {
    decisions.push({
      decision: "repository_name",
      question: `What should the new repository under ${target.account} be called?`,
      options: [],
    });
  }
  if (needsProject) {
    decisions.push({
      decision: "project",
      question: `Which Azure DevOps project in ${target.account} should contain the repository?`,
      options: [],
    });
  }
  if (target.allowed_visibilities.length > 1) {
    decisions.push({
      decision: "visibility",
      question: "Which visibility should the repository have?",
      options: target.allowed_visibilities,
    });
  }
  decisions.push(workspaceDecision(name, path, parts.unlinkedWorkspaces));
  const rulesets = rulesetsDecision(parts.optional);
  if (rulesets) decisions.push(rulesets);

  return {
    ...base,
    target,
    enterprise: { id: enterprise.id, name: enterprise.name, slug: enterprise.slug },
    connection: {
      id: target.connection_id,
      provider: target.provider,
      host: target.host,
      account: target.account,
    },
    proposed: {
      action: "create_repository_and_workspace",
      repo_name: repoName,
      ...(target.project ? { project: target.project } : {}),
      visibility,
      workspace_name: repoName,
      ruleset_ids: parts.required.map((r) => r.id),
    },
    rulesets: rulesetSection(parts),
    existing_unlinked_workspaces: parts.unlinkedWorkspaces,
    decisions_needed: decisions,
    next:
      `${why} infracodebase can create it on ${providerLabel(target.provider)} under ${target.account} with the ` +
      "user's own connected account. Show the user this plan and ask them to answer each item in " +
      "decisions_needed. Do not call setup_workspace until they have. Then call setup_workspace with " +
      `create_repo true, repo_name, visibility, enterprise_id ${enterprise.id}, connection_id ` +
      `${target.connection_id}, and either workspace_name + ruleset_ids or existing_workspace_id. It ` +
      "creates the repository, links it, and returns the clone URL to add as the git remote." +
      (needsProject
        ? " Pass the confirmed Azure DevOps project name as project."
        : target.project
          ? ` Confirm the destination is the pinned Azure DevOps project "${target.project}".`
          : "") +
      (status === "repo_not_found"
        ? " The checkout already has a remote, so the user will point it at the new repository with `git remote set-url origin`."
        : ""),
  };
}

export const planWorkspaceSetup: ToolDef = {
  name: "plan_workspace_setup",
  async run(ctx, a) {
    const plan = (await makePlan(ctx, a)) as Record<string, unknown>;
    const plan_id = savePlan({ ...a }, plan);
    if (!plan_id) return plan;
    return {
      ...plan,
      plan_id,
      next:
        "Show the person this plan and ask them to answer each item in decisions_needed. Do not call " +
        "setup_workspace until they have. Then call setup_workspace with plan_id " + plan_id + " and changes " +
        "holding only their answers (workspace_name, ruleset_ids, existing_workspace_id, repo_name, " +
        "visibility, project or branch). The plan supplies everything else. Without a plan_id, the " +
        "equivalent arguments are: " +
        String(plan.next ?? "").replace(/^.*?Then call setup_workspace with /s, ""),
    };
  },
};

/** Plan again with the same input, for setup_workspace to check the plan is current. */
export async function replan(ctx: Parameters<ToolDef["run"]>[0], a: Parameters<ToolDef["run"]>[1]) {
  return (await makePlan(ctx, a)) as Record<string, unknown>;
}

async function makePlan(ctx: Parameters<ToolDef["run"]>[0], a: Parameters<ToolDef["run"]>[1]) {
  {
    const { client } = ctx;

    // The enterprises and connections in scope: needed to find an existing
    // repo and to say where a new one could live, but not for a repo that is
    // already governed, so loaded only once a path needs them.
    const loadScope = async () => {
      const enterprises = rows<Enterprise>(await client.listEnterprises());
      const enterpriseScope = a.enterprise_id
        ? enterprises.filter((e) => e.id === a.enterprise_id)
        : enterprises;
      if (a.enterprise_id && enterpriseScope.length === 0) {
        throw new Error(
          `enterprise_id ${a.enterprise_id} is not an enterprise this token can access. Call list_enterprises.`
        );
      }
      if (enterpriseScope.length === 0) {
        throw new Error(
          "This token belongs to no enterprise. Ask an enterprise admin for an invitation before setting up a repo."
        );
      }
      return Promise.all(
        enterpriseScope.map(async (enterprise) => {
          let connections = rows<Connection>(await client.listVcsConnections(enterprise.id));
          if (a.connection_id) connections = connections.filter((c) => c.id === a.connection_id);
          return { enterprise, connections };
        })
      );
    };

    let detected;
    try {
      detected = await ctx.resolveRepoUrl(a.repo_url);
    } catch (err) {
      // Only "git looked everywhere and found no remote" means a repository
      // has to be created. A detection failure (git missing, timed out,
      // refused the directory) must not become a plan to create a duplicate
      // of a repository that exists; it stays an error asking for repo_url.
      if (a.repo_url || !(err instanceof NoRemoteError)) throw err;
      return missingRepoPlan(client, {
        status: "no_remote",
        repo: { url: null, resolved_from: null, detail: err.message },
        repoName: a.repo_name,
        scope: await loadScope(),
      });
    }
    const repo = { url: detected.repo_url, resolved_from: detected.resolved_from };

    // The server parses the URL (any provider, ssh or https) and tells us
    // whether the repo is already governed, so no client-side URL parsing.
    const context = (await client.resolveWorkspaceContext({
      repoUrl: repo.url,
    })) as ContextResponse;

    if (context.status === "linked") {
      return {
        status: "already_linked",
        repo,
        workspace: context.workspace,
        next: "This repo is already governed. Nothing to set up: use the context from get_workspace_context and write against its rulesets.",
      };
    }
    if (context.status !== "unlinked") {
      return {
        status: context.status,
        repo,
        message: context.message,
        candidates: context.candidates,
        next: "Follow `message` before doing anything else.",
      };
    }

    const owner = context.owner ?? "";
    const name = context.name ?? "";
    const path = `${owner}/${name}`;
    const scope = await loadScope();

    // Search every enterprise's connections for the repo path concurrently. A
    // single match settles both the enterprise and the connection without a
    // question; several matches become a decision for the user.
    const matches: Match[] = [];
    const similar: Array<{ enterprise_id: string; connection_id: string; path: string; web_url?: string }> = [];
    const scanned: Array<{
      enterprise_id: string;
      connection_id: string;
      provider?: string;
      account?: string;
      repos_matching_name: number;
      /** Set when this connection could not be searched as the user. */
      error?: string;
    }> = [];

    await Promise.all(
      scope.map(async ({ enterprise, connections }) => {
        await Promise.all(
          connections.map(async (connection) => {
            let repos: VcsRepo[];
            try {
              repos = rows<VcsRepo>(await client.listVcsRepos(enterprise.id, connection.id, name));
            } catch (err) {
              // A GitHub connection answers 403 for a person who has not
              // connected their own account. That is not "the repo is not
              // here": record it and keep scanning, so the create targets
              // can still say "connect your GitHub account" instead of the
              // whole plan failing on the raw 403.
              if (!(err instanceof ApiError && err.code === "vcs_user_authorization_required")) throw err;
              scanned.push({
                enterprise_id: enterprise.id,
                connection_id: connection.id,
                provider: connection.provider,
                account: connection.account,
                repos_matching_name: 0,
                error: err.message,
              });
              return;
            }
            scanned.push({
              enterprise_id: enterprise.id,
              connection_id: connection.id,
              provider: connection.provider,
              account: connection.account,
              repos_matching_name: repos.length,
            });
            for (const r of repos) {
              // The API already filtered by name, so every non-exact hit is a
              // plausible "did you mean" (a fork, a different org, a rename).
              if (sameIgnoringCase(r.path, path)) matches.push({ enterprise, connection, repo: r });
              else {
                similar.push({
                  enterprise_id: enterprise.id,
                  connection_id: connection.id,
                  path: r.path,
                  web_url: r.web_url,
                });
              }
            }
          })
        );
      })
    );

    if (matches.length === 0) {
      // The remote names a repo nobody can see. It probably does not exist
      // yet: offer the create targets for the remote's owner, named after
      // the remote.
      return missingRepoPlan(client, {
        status: "repo_not_found",
        repo: { ...repo, path, owner, name },
        repoName: a.repo_name ?? (name || undefined),
        owner: owner || undefined,
        scope,
        extra: { scanned, similar: similar.slice(0, 5) },
      });
    }

    if (matches.length > 1) {
      return {
        status: "needs_decision",
        repo: { ...repo, path, owner, name },
        decisions_needed: [
          {
            decision: "connection",
            question: `Which enterprise and connection should govern ${path}?`,
            options: matches.map((m) => ({
              enterprise_id: m.enterprise.id,
              enterprise: m.enterprise.name,
              connection_id: m.connection.id,
              provider: m.connection.provider,
              account: m.connection.account,
            })),
          },
        ],
        next: "Ask the user to pick one, then call plan_workspace_setup again with that enterprise_id and connection_id.",
      };
    }

    const [match] = matches;
    const parts = await enterprisePlanParts(client, match.enterprise.id);

    const owning = parts.workspaceRows.find(
      (w) =>
        w.linked_repository &&
        sameIgnoringCase(`${w.linked_repository.owner}/${w.linked_repository.name}`, path)
    );
    if (owning) {
      return {
        status: "already_linked",
        repo: { ...repo, path, owner, name },
        workspace: { id: owning.id, name: owning.name, slug: owning.slug },
        next: `Workspace "${owning.name}" already owns ${path}. Call get_workspace_context with workspace_id ${owning.id}.`,
      };
    }

    const branch = match.repo.default_branch || "main";
    const decisions: Decision[] = [workspaceDecision(name, path, parts.unlinkedWorkspaces)];
    const rulesets = rulesetsDecision(parts.optional);
    if (rulesets) decisions.push(rulesets);
    if (!match.repo.default_branch) {
      decisions.push({
        decision: "branch",
        question: "Which branch should be linked? The provider reported no default branch, so the repo may be empty.",
        options: [],
      });
    }

    return {
      status: "ready",
      repo: {
        ...repo,
        path: match.repo.path,
        owner,
        name,
        default_branch: match.repo.default_branch,
        web_url: match.repo.web_url,
      },
      enterprise: { id: match.enterprise.id, name: match.enterprise.name, slug: match.enterprise.slug },
      connection: {
        id: match.connection.id,
        provider: match.connection.provider,
        host: match.connection.host,
        account: match.connection.account,
      },
      proposed: {
        action: "create_workspace",
        workspace_name: name,
        branch,
        ruleset_ids: parts.required.map((r) => r.id),
      },
      rulesets: rulesetSection(parts),
      existing_unlinked_workspaces: parts.unlinkedWorkspaces,
      decisions_needed: decisions,
      next:
        "Show the user this plan and ask them to answer each item in decisions_needed. Do not call " +
        `setup_workspace until they have. Then call setup_workspace with enterprise_id ${match.enterprise.id}, ` +
        `connection_id ${match.connection.id}, repo_path "${match.repo.path}", branch "${branch}", and either ` +
        "workspace_name + ruleset_ids or existing_workspace_id.",
    };
  }
}
