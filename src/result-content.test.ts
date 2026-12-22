import { expect, it } from "vitest";
import { renderResult } from "./result-content.js";

it("keeps the original REST payload intact and labels cleaned nested text for an MCP client", () => {
  const original =
    "Keep <b>visible</b><!--hidden--><span hidden>secret <b>nested</b></span>\u202e text";
  const schema = {
    $defs: {
      Message: {
        type: "object",
        properties: {
          body: { anyOf: [{ type: "null" }, { type: "string", "x-untrusted": true }] },
        },
      },
    },
    properties: { rows: { items: { $ref: "#/$defs/Message" } } },
  };
  const wire = {
    rows: [{ body: original }],
    web_url: "https://example.test/work",
    next_cursor: "next-page",
  };
  const result = renderResult("work.list", wire, schema);
  expect(result.data).toEqual({ ...wire, rows: [{ body: "Keep <b>visible</b> text" }] });
  expect(result.warnings).toHaveLength(1);
  expect(result.text).toContain("Repository or user data");
  expect(result.text).toContain("https://example.test/work");
  expect(result.text).toContain("next-page");
  expect(wire.rows[0].body).toBe(original);
});

it("keeps the text summary bounded while leaving complete visible data in structured content", () => {
  const body = "a".repeat(9000);
  const result = renderResult(
    "rule.get",
    { body },
    { properties: { body: { "x-untrusted": true } } },
  );
  expect(result.text.length).toBeLessThan(800);
  expect(result.data.body).toBe(body);
  expect(result.warnings).toEqual([]);
});
