import { expect, it, vi } from "vitest";
import type { InfracodebaseClient } from "./client.js";
import { resolveReferences } from "./resource-references.js";
const properties = {
  enterprise_slug: { "x-resolves-to": "enterprise_id" },
  workspace_slug: { "x-resolves-to": "workspace_id" },
  ruleset_slug: { "x-resolves-to": "ruleset_id" },
};
const path = "/enterprises/{eid}/workspaces/{wid}/rulesets/{rid}";

it("keeps supplied opaque IDs and the reviewed version intact without a lookup", async () => {
  const callManifestResource = vi.fn();
  const args = {
    enterprise_id: "a/b",
    workspace_id: "not-an-encoded-id",
    ruleset_id: "rs",
    etag: '"original"',
  };
  expect(
    await resolveReferences(args, properties, path, {
      callManifestResource,
    } as unknown as InfracodebaseClient),
  ).toEqual(args);
  expect(callManifestResource).not.toHaveBeenCalled();
});
it("refuses ambiguous scoped slugs before any mutation", async () => {
  const callManifestResource = vi.fn().mockResolvedValue({
    data: {
      data: [
        { id: "one", slug: "policy" },
        { id: "two", slug: "policy" },
      ],
    },
  });
  await expect(
    resolveReferences(
      { enterprise_id: "e", workspace_id: "w", ruleset_slug: "policy" },
      properties,
      path,
      { callManifestResource } as unknown as InfracodebaseClient,
    ),
  ).rejects.toThrow("Choose one visible ruleset");
  expect(callManifestResource).toHaveBeenCalledExactlyOnceWith(
    "GET",
    "/enterprises/e/workspaces/w/rulesets?slug=policy&limit=2",
    {},
  );
});
it("requires a parent for a workspace slug and rejects contradictory selectors", async () => {
  const client = { callManifestResource: vi.fn() } as unknown as InfracodebaseClient;
  await expect(
    resolveReferences({ workspace_slug: "shared" }, properties, path, client),
  ).rejects.toThrow("Supply enterprise_id");
  await expect(
    resolveReferences({ enterprise_id: "a", enterprise_slug: "b" }, properties, path, client),
  ).rejects.toThrow("Choose either enterprise_id");
  expect(client.callManifestResource).not.toHaveBeenCalled();
});
