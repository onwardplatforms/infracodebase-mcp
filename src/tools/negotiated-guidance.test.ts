import { describe, it, expect } from "vitest";
import { z } from "zod";
import snapshot from "../fixtures/manifest.json" with { type: "json" };
import { TOOL_SHAPES } from "./validation.js";
import { negotiatedDescription, curatedExamples } from "./negotiated-guidance.js";

describe("negotiated curated tools", () => {
  for (const [name, shape] of Object.entries(TOOL_SHAPES)) {
    it(name + " publishes bounded guidance and examples that match the packaged arguments", () => {
      const op = snapshot.tools.find((t) => t.name === name);
      const description = negotiatedDescription(name, op?.description);
      expect(description?.length).toBeGreaterThanOrEqual(300);
      expect(description?.length).toBeLessThanOrEqual(600);
      const examples = curatedExamples[name] ?? op?.examples ?? [];
      const schema = z.strictObject(shape);
      for (const example of examples)
        expect(schema.safeParse(example)).toMatchObject({ success: true });
    });
  }
});
