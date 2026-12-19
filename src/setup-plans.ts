/**
 * Plans from plan_workspace_setup, for setup_workspace to apply (spec 3.8, 7.2).
 *
 * setup_workspace takes the plan_id plus the person's explicit changes, so what
 * it creates can't drift from what the person approved. Before applying, it
 * plans again: if anything the plan relied on changed (the repository, the
 * connection, the required rulesets), it refuses and asks for a new plan. It
 * also records each finished step, so a retry with the same plan_id resumes
 * instead of creating a second repository or workspace.
 */
import { createHash, randomUUID } from "node:crypto";

type Args = Record<string, unknown>;

export type StoredPlan = {
  id: string;
  /** The arguments plan_workspace_setup was called with, to plan again. */
  planInput: Args;
  /** setup_workspace arguments the plan proposes. */
  base: Args;
  fingerprint: string;
  /** One request ID for the whole plan, so a retried creation returns the same workspace. */
  requestId: string;
  progress: { repository?: { path: string; branch: string; web_url?: string; clone_url?: string }; workspace_id?: string };
  createdAt: number;
};

const plans = new Map<string, StoredPlan>();
const ttlMs = 24 * 60 * 60 * 1000;

/** What a plan relies on. A change to any of it makes the plan out of date. */
export function fingerprint(plan: Args) {
  const pick = (v: unknown) => (v && typeof v === "object" ? v : undefined) as Args | undefined;
  const proposed = pick(plan.proposed);
  const rulesets = pick(plan.rulesets);
  const required = (rulesets?.required as Args[] | undefined)?.map((r) => r.id).sort();
  return createHash("sha256")
    .update(
      JSON.stringify({
        status: plan.status,
        enterprise: pick(plan.enterprise)?.id,
        connection: pick(plan.connection)?.id,
        repo: pick(plan.repo)?.path,
        action: proposed?.action,
        branch: proposed?.branch,
        required,
      }),
    )
    .digest("hex");
}

/** The setup_workspace arguments a ready plan proposes. */
export function proposedSetup(plan: Args): Args | undefined {
  const proposed = plan.proposed as Args | undefined;
  const enterprise = plan.enterprise as Args | undefined;
  const connection = plan.connection as Args | undefined;
  if (!proposed || !enterprise?.id || !connection?.id) return undefined;
  const common = {
    enterprise_id: enterprise.id,
    connection_id: connection.id,
    workspace_name: proposed.workspace_name,
    ruleset_ids: proposed.ruleset_ids,
  };
  if (proposed.action === "create_repository_and_workspace")
    return {
      ...common,
      create_repo: true,
      repo_name: proposed.repo_name,
      visibility: proposed.visibility,
      ...(proposed.project !== undefined && { project: proposed.project }),
    };
  return { ...common, repo_path: (plan.repo as Args | undefined)?.path, branch: proposed.branch };
}

export function savePlan(planInput: Args, plan: Args): string | undefined {
  const base = proposedSetup(plan);
  if (!base) return undefined;
  const now = Date.now();
  for (const [id, stored] of plans) if (now - stored.createdAt > ttlMs) plans.delete(id);
  const id = "plan_" + randomUUID();
  plans.set(id, {
    id,
    planInput,
    base,
    fingerprint: fingerprint(plan),
    requestId: randomUUID(),
    progress: {},
    createdAt: now,
  });
  return id;
}

export function loadPlan(id: string) {
  const plan = plans.get(id);
  return plan && Date.now() - plan.createdAt <= ttlMs ? plan : undefined;
}

/** The arguments for this attempt: the plan, the person's changes, and what an
 * earlier attempt already finished. */
export function setupArguments(plan: StoredPlan, changes: Args) {
  const args: Args = { ...plan.base, ...changes, request_id: plan.requestId };
  const { repository, workspace_id } = plan.progress;
  if (repository) {
    // The repository exists: link it, never create it again.
    delete args.create_repo;
    delete args.repo_name;
    delete args.visibility;
    delete args.repo_description;
    delete args.project;
    args.repo_path = repository.path;
    args.branch = repository.branch;
  }
  if (workspace_id) {
    args.existing_workspace_id = workspace_id;
    delete args.workspace_name;
  }
  return args;
}

/** Record the steps a setup attempt finished. */
export function recordProgress(plan: StoredPlan, result: Args) {
  const repository = result.repository as Args | undefined;
  if (repository?.path && typeof repository.path === "string")
    plan.progress.repository = {
      path: repository.path,
      branch: String(repository.default_branch ?? "main"),
      ...(typeof repository.web_url === "string" && { web_url: repository.web_url }),
      ...(typeof repository.clone_url === "string" && { clone_url: repository.clone_url }),
    };
  if (typeof result.workspace_id === "string") plan.progress.workspace_id = result.workspace_id;
}
