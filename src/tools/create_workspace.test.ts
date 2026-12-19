import { describe, it, expect, vi } from "vitest";
import { createWorkspace } from "./create_workspace.js";
import { mockClient, mockContext } from "../test-helpers.js";

describe("create_workspace", () => {
  it("refuses to create a workspace without a repository, before calling the API", async () => {
    const client = mockClient({ createWorkspace: vi.fn().mockResolvedValue({}) });
    await expect(
      createWorkspace.run(mockContext({ client }), {
        enterprise_id: "ent_1",
        name: "infra",
        ruleset_ids: ["rs_1"],
      })
    ).rejects.toThrow(/missing: connection_id, repo_path, branch.*create_repo/);
    expect(client.createWorkspace).not.toHaveBeenCalled();
  });

  it("sends the repository block with the workspace", async () => {
    const client = mockClient({ createWorkspace: vi.fn().mockResolvedValue({}) });
    await createWorkspace.run(mockContext({ client }), {
      enterprise_id: "ent_1",
      name: "infra",
      connection_id: "conn_1",
      repo_path: "acme/platform/network",
      branch: "main",
    });

    const [, body] = client.createWorkspace.mock.calls[0];
    expect(body.repository).toEqual({
      connection_id: "conn_1",
      path: "acme/platform/network",
      branch: "main",
    });
  });

  // Every partial combination must reject — the guard is all-or-nothing and
  // field-agnostic, so cover both the one-field and two-field cases to lock
  // that in against a refactor to hard-coded per-field checks.
  it.each([
    { name: "connection_id only", repo: { connection_id: "conn_1" } },
    { name: "repo_path only", repo: { repo_path: "acme/platform" } },
    { name: "branch only", repo: { branch: "main" } },
    {
      name: "connection_id + repo_path, no branch",
      repo: { connection_id: "conn_1", repo_path: "acme/platform" },
    },
    {
      name: "connection_id + branch, no repo_path",
      repo: { connection_id: "conn_1", branch: "main" },
    },
    {
      name: "repo_path + branch, no connection_id",
      repo: { repo_path: "acme/platform", branch: "main" },
    },
  ])("rejects a partial repo link ($name)", async ({ repo }) => {
    const client = mockClient({ createWorkspace: vi.fn().mockResolvedValue({}) });
    await expect(
      createWorkspace.run(mockContext({ client }), {
        enterprise_id: "ent_1",
        name: "infra",
        ...repo,
      })
    ).rejects.toThrow(/needs connection_id, repo_path, and branch \(missing: /);

    expect(client.createWorkspace).not.toHaveBeenCalled();
  });
});
