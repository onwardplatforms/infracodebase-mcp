import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
const run = promisify(execFile);

export async function runClaude(prompt, cwd, env, entry) {
  const config = JSON.stringify({
    mcpServers: { infracodebase: { command: process.execPath, args: [entry], env } },
  });
  const configPath = join(cwd, "mcp-config.json");
  await writeFile(configPath, config, { mode: 0o600 });
  const args = [
    "-p",
    "--setting-sources",
    "",
    "--disable-slash-commands",
    "--strict-mcp-config",
    "--mcp-config",
    configPath,
    "--tools",
    "",
    "--allowedTools",
    "mcp__infracodebase__*",
    "--permission-mode",
    "dontAsk",
    "--no-session-persistence",
    "--output-format",
    "json",
    "--model",
    process.env.EVAL_CLAUDE_MODEL ?? "sonnet",
    "--max-turns",
    "8",
    "--max-budget-usd",
    "0.5",
    "--",
    prompt,
  ];
  const { stdout } = await run("claude", args, { cwd, timeout: 120_000 });
  return JSON.parse(stdout);
}

export async function runCodex(prompt, cwd, env, entry) {
  const config = [
    ["command", process.execPath],
    ["args", [entry]],
    ["required", true],
    ["env_vars", Object.keys(env)],
  ].flatMap(([key, value]) => ["-c", `mcp_servers.infracodebase.${key}=${JSON.stringify(value)}`]);
  const execution = run(
    "codex",
    [
      "exec",
      "--ephemeral",
      "--ignore-user-config",
      "--skip-git-repo-check",
      "--sandbox",
      "read-only",
      "--disable",
      "shell_tool",
      "-c",
      'web_search="disabled"',
      "--json",
      ...config,
      "--",
      prompt,
    ],
    { cwd, env: { ...process.env, ...env }, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 },
  );
  execution.child.stdin.end();
  const { stdout } = await execution;
  const events = stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const completed = events.findLast((event) => event.type === "turn.completed");
  const answer = events.findLast(
    (event) => event.type === "item.completed" && event.item.type === "agent_message",
  );
  return {
    is_error: !completed,
    result: answer?.item.text ?? "Codex did not complete the turn",
    usage: completed?.usage,
  };
}
