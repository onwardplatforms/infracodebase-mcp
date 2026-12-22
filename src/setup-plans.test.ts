import { describe, expect, it } from "vitest";
import { fingerprint, loadPlan, recordProgress, savePlan, setupArguments } from "./setup-plans.js";

const ready = {
  status: "ready",
  repo: { path: "acme/infra" },
  enterprise: { id: "ent-1" },
  connection: { id: "conn-1" },
  proposed: { action: "create_workspace", workspace_name: "infra", branch: "main", ruleset_ids: ["rs-1"] },
  rulesets: { required: [{ id: "rs-1" }], optional: [] },
};
const create = {
  ...ready,
  proposed: {
    action: "create_repository_and_workspace",
    repo_name: "infra",
    visibility: "private",
    workspace_name: "infra",
    ruleset_ids: ["rs-1"],
  },
};

describe("setup plans", () => {
  it("proposes the plan's arguments, with the person's changes on top and one request ID", () => {
    const id = savePlan({ repo_url: "acme/infra" }, ready)!;
    const plan = loadPlan(id)!;
    const args = setupArguments(plan, { workspace_name: "Infra prod" });
    expect(args).toMatchObject({
      enterprise_id: "ent-1",
      connection_id: "conn-1",
      repo_path: "acme/infra",
      branch: "main",
      ruleset_ids: ["rs-1"],
      workspace_name: "Infra prod",
    });
    expect(setupArguments(plan, {}).request_id).toBe(args.request_id);
  });

  it("returns no plan_id for a plan with nothing to apply", () => {
    expect(savePlan({}, { status: "already_linked" })).toBeUndefined();
  });

  it("changes its fingerprint when something the plan relied on changes", () => {
    expect(fingerprint(ready)).toBe(fingerprint({ ...ready, decisions_needed: [] }));
    expect(fingerprint(ready)).not.toBe(fingerprint({ ...ready, connection: { id: "conn-2" } }));
    expect(fingerprint(ready)).not.toBe(
      fingerprint({ ...ready, rulesets: { required: [{ id: "rs-1" }, { id: "rs-2" }] } }),
    );
  });

  it("links the repository an earlier attempt created instead of creating it again", () => {
    const plan = loadPlan(savePlan({}, create)!)!;
    expect(setupArguments(plan, {}).create_repo).toBe(true);
    recordProgress(plan, {
      status: "repository_created_but_setup_failed",
      repository: { path: "acme/infra", default_branch: "main", web_url: "https://example.org/acme/infra" },
    });
    const retry = setupArguments(plan, {});
    expect(retry.create_repo).toBeUndefined();
    expect(retry.repo_name).toBeUndefined();
    expect(retry).toMatchObject({ repo_path: "acme/infra", branch: "main" });
  });

  it("links the workspace an earlier attempt created instead of creating a second one", () => {
    const plan = loadPlan(savePlan({}, ready)!)!;
    recordProgress(plan, { status: "workspace_ready_but_link_failed", workspace_id: "ws-1" });
    const retry = setupArguments(plan, {});
    expect(retry.existing_workspace_id).toBe("ws-1");
    expect(retry.workspace_name).toBeUndefined();
  });
});
