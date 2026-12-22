import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

const release = { version: "3.107.0", summary: "Add webhooks.", notes: "### Added\n- Webhooks" };
const valid = JSON.stringify(release);

function run(text: string, current = "3.106.0", stopReason = "end_turn") {
  const dir = mkdtempSync(join(tmpdir(), "release-response-"));
  try {
    const path = join(dir, "output");
    writeFileSync(path, "");
    const result = spawnSync("python3", ["scripts/release-response.py", current], {
      env: { ...process.env, GITHUB_OUTPUT: path },
      encoding: "utf8",
      input: JSON.stringify({
        stop_reason: stopReason,
        content: [
          { type: "text", text: text.slice(0, 10) },
          { type: "text", text: text.slice(10) },
        ],
      }),
    });
    if (result.error) throw result.error;
    return { status: result.status, output: readFileSync(path, "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

it.each(["", "```json\n"])(
  "preserves mixed escaped and literal line breaks with opening fence %j",
  (opening) => {
    const text =
      opening +
      [
        "{",
        '  "version": "3.107.0",',
        '  "summary": "Add webhooks.",',
        '  "notes": "### Added\\n- Webhooks\\n\\n### Improved\\n- Settings',
        "- Pending invitations",
        "",
        "### Fixed",
        '- Audit logs."',
        "}",
        "```",
      ].join("\n");
    expect(run(text)).toEqual({
      status: 0,
      output:
        "version=3.107.0\nsummary=Add webhooks.\nnotes<<EOF\n### Added\n- Webhooks\n\n### Improved\n- Settings\n- Pending invitations\n\n### Fixed\n- Audit logs.\nEOF\n",
    });
  }
);

it.each([valid, "  ```JSON\r\n  " + valid + "\r\n``` ", "```\n" + valid + "\n```"])(
  "accepts compact JSON %s",
  (text) => {
    expect(run(text)).toEqual({
      status: 0,
      output: "version=3.107.0\nsummary=Add webhooks.\nnotes<<EOF\n### Added\n- Webhooks\nEOF\n",
    });
  }
);

it("preserves quotes, braces, backslashes and literal escape sequences across a numeric bump", () => {
  const notes = 'Use "}" and \\n in C:\\temp';
  expect(run(JSON.stringify({ ...release, notes, version: "3.100.0" }), "3.99.9").output).toContain(
    "\n" + notes + "\nEOF\n"
  );
});

it("rejects a non-version baseline instead of bypassing the package version check", () => {
  expect(run(valid, "a".repeat(40))).toEqual({ status: 1, output: "" });
});

it.each([
  "",
  "null",
  "[]",
  "{}",
  valid.slice(0, -1),
  valid + valid,
  "Here is JSON:\n" + valid,
  "```json\n" + valid,
  '{"version":"1.2.3",' + valid.slice(1),
  valid.replace("Webhooks", "bad\\q"),
  valid.replace("Webhooks", "bad\u0000"),
  ...[
    { version: "3.106.0" },
    { version: "3.99.0" },
    { version: "3.107" },
    { version: "3.107.0\n" },
    { notes: null },
    { notes: [] },
    { notes: "  \n" },
    { notes: undefined },
    { notes: "x\nEOF\nversion=9.9.9" },
    { summary: "" },
    { summary: "x\nversion=9.9.9" },
    { extra: 1 },
  ].map((fields) => JSON.stringify({ ...release, ...fields })),
])("rejects invalid release data without writing outputs %s", (text) => {
  expect(run(text)).toEqual({ status: 1, output: "" });
});

it("rejects a truncated API turn even if the JSON parses", () => {
  expect(run(valid, "3.106.0", "max_tokens")).toEqual({ status: 1, output: "" });
});
