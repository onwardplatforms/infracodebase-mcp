"""Validate a Messages response before emitting any GitHub Actions outputs."""

import json
import os
import re
import sys


def unique_fields(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError("Duplicate JSON field")
    return fields


def parse_release(response, current):
    if not isinstance(response, dict) or response.get("stop_reason") != "end_turn":
        raise ValueError("Expected a completed API response")
    blocks = response.get("content")
    if not isinstance(blocks, list) or not all(isinstance(b, dict) for b in blocks):
        raise ValueError("Invalid API content")
    parts = [b.get("text") for b in blocks if b.get("type") == "text"]
    if not parts or not all(isinstance(part, str) for part in parts):
        raise ValueError("Missing API text")
    text = "".join(parts).strip()
    # The model can emit just a closing fence or a complete fenced block.
    fence = re.fullmatch(
        r"(?:```(?:json)?[ \t]*\r?\n)?(.*?)\r?\n[ \t]*```", text, re.I | re.S
    )
    if fence:
        text = fence[1]

    # The model sometimes mixes escaped and literal newlines in Markdown.
    # Relax string controls only for the inner JSON, then check every field.
    release = json.loads(text, strict=False, object_pairs_hook=unique_fields)
    if not isinstance(release, dict) or release.keys() != {"version", "summary", "notes"}:
        raise ValueError("Expected exactly version, summary and notes")
    for field, value in release.items():
        if not isinstance(value, str) or not value.strip():
            raise ValueError(f"Expected nonempty text for {field}")
        if re.search(r"[\x00-\x09\x0b-\x1f\x7f]", value.replace("\r\n", "\n")):
            raise ValueError(f"Unexpected control character in {field}")
    if "\n" in release["summary"]:
        raise ValueError("Expected a single-line summary")

    version = release["version"]
    semver = r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}"
    if not re.fullmatch(semver, version):
        raise ValueError("Invalid release version")
    if not re.fullmatch(semver, current):
        raise ValueError("Invalid current version")
    if tuple(map(int, version.split("."))) <= tuple(map(int, current.split("."))):
        raise ValueError(f"Version {version} must be newer than {current}")

    notes = release["notes"].replace("\r\n", "\n")
    if "EOF" in notes.split("\n"):
        raise ValueError("Release notes contain the output delimiter")
    return f"version={version}\nsummary={release['summary']}\nnotes<<EOF\n{notes}\nEOF\n"


if __name__ == "__main__":
    try:
        outputs = parse_release(json.load(sys.stdin, object_pairs_hook=unique_fields), sys.argv[1])
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
            output.write(outputs)
        # Keep dry-run output visible without interpreting notes as runner commands.
        for line in outputs.splitlines():
            print(f"| {line}")
    except ValueError as error:
        sys.exit(f"Invalid release response: {error}")
