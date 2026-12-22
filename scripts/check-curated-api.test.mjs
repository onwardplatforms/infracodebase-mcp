import { strict as assert } from "node:assert";
import test from "node:test";
import { networkReferences } from "./check-curated-api.mjs";

test("permits local inputs and the public client, and reports direct network transports", () => {
  assert.deepEqual(
    networkReferences(
      "tool.ts",
      'import { readFile } from "node:fs/promises"; await ctx.client.getWorkspace(id);',
    ),
    [],
  );
  assert.deepEqual(
    networkReferences(
      "tool.ts",
      'import {request} from "node:https";\nconst transport = globalThis.fetch;\nawait import("undici");',
    ),
    ["tool.ts:1", "tool.ts:2", "tool.ts:3"],
  );
});
