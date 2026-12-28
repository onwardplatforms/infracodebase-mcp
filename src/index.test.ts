/** The commands and the server as a user starts them, against a stand-in instance. */
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const stdio = vi.hoisted(() => ({ transport: undefined as unknown }));
vi.mock("@modelcontextprotocol/sdk/server/stdio.js", () => ({
  // A constructor that returns an object hands back that object.
  StdioServerTransport: function () {
    return stdio.transport;
  },
}));

const manifest = readFileSync(new URL("./fixtures/manifest.json", import.meta.url));
const other = { clientId: "c", resource: "r", accessToken: "a", refreshToken: "r", expiresAt: 1 };

let instance: http.Server;
let origin: string;
let directory: string;
let credentialPath: string;
let oauthRequests: string[];
let apiTokens: Set<string>;
let accepted: Set<string>;
let revokeStatus: number;
let output: string;
let exitCode: number | undefined;
const cleanups: Array<() => unknown> = [];

beforeEach(async () => {
  oauthRequests = [];
  apiTokens = new Set();
  accepted = new Set(["saved", "token-env", "token-flag"]);
  revokeStatus = 200;
  output = "";
  exitCode = undefined;
  instance = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const send = (status: number, value: unknown) =>
      response
        .writeHead(status, { "Content-Type": "application/json" })
        .end(Buffer.isBuffer(value) ? value : JSON.stringify(value));
    const url = request.url!.split("?")[0];
    if (url.startsWith("/api/mcp/oauth/")) {
      oauthRequests.push(path.basename(url));
      if (url.endsWith("/cli")) return send(200, { client_id: "infracodebase-cli" });
      if (url.endsWith("/revoke")) return send(revokeStatus, {});
      const token = body.includes("grant_type=refresh_token") ? "renewed" : "signed-in";
      accepted.add(token);
      return send(200, { access_token: token, refresh_token: "next", expires_in: 3600 });
    }
    const token = request.headers.authorization?.replace("Bearer ", "") ?? "";
    apiTokens.add(token);
    if (!accepted.has(token)) return send(401, { message: "Unauthorized" });
    if (url.endsWith("/mcp/manifest")) return send(200, manifest);
    if (url.endsWith("/me")) return send(200, { id: "u", email: "dev@example.test" });
    if (url.endsWith("/enterprises")) {
      const data = [{ id: "ent-1", name: "Example", slug: "example", role: "MEMBER" }];
      return send(200, { object: "list", data, has_more: false, next_cursor: null });
    }
    return send(404, { message: "Not found" });
  });
  await new Promise<void>((resolve) => instance.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(instance.address() as AddressInfo).port}`;
  directory = await mkdtemp(path.join(os.tmpdir(), "infracodebase-cli-test-"));
  credentialPath = path.join(directory, "infracodebase", "credentials.json");
  vi.stubEnv("HOME", directory);
  vi.stubEnv("XDG_CONFIG_HOME", directory);
  vi.stubEnv("INFRACODEBASE_API_URL", `${origin}/api/v1`);
  vi.stubEnv("INFRACODEBASE_TOKEN", undefined);
  vi.stubEnv("INFRACODEBASE_MCP_ANALYTICS", "0");
  vi.spyOn(console, "error").mockImplementation((...args) => void (output += `${args.join(" ")}\n`));
  vi.spyOn(process, "exit").mockImplementation((code) => {
    exitCode = Number(code);
    return undefined as never;
  });
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  instance.closeAllConnections();
  await new Promise((resolve) => instance.close(resolve));
  await rm(directory, { recursive: true, force: true });
});

/** Start the program with these arguments, as `infracodebase <args>` does. */
async function start(...args: string[]) {
  const { argv } = process;
  process.argv = [argv[0], "infracodebase", ...args];
  vi.resetModules();
  await import("./index.js").finally(() => (process.argv = argv));
}

/** Run `login` and answer it as the browser would. */
async function signIn(answer: Record<string, string>, finished: string) {
  await start("login", "--no-open");
  await vi.waitFor(() => expect(output).toContain("/mcp/authorize"));
  const request = new URL(/http\S+authorize\S+/.exec(output)![0]).searchParams;
  const callback = new URL(request.get("redirect_uri")!);
  callback.search = String(new URLSearchParams({ ...answer, state: request.get("state")! }));
  await fetch(callback);
  await vi.waitFor(() => expect(output).toContain(finished), { timeout: 3_000 });
}

async function save(login: { accessToken?: string; expiresAt?: number } = {}) {
  const saved = {
    clientId: "infracodebase-cli",
    resource: `${origin}/api/v1`,
    accessToken: "saved",
    refreshToken: "refresh",
    expiresAt: Date.now() + 3_600_000,
    ...login,
  };
  await mkdir(path.dirname(credentialPath), { recursive: true });
  const file = { version: 1, instances: { [origin]: saved, "https://other.example": other } };
  await writeFile(credentialPath, JSON.stringify(file), { mode: 0o600 });
}
const logins = async () => JSON.parse(await readFile(credentialPath, "utf8")).instances;

/** Start the server the way an MCP client does, and connect to it. */
async function connect(...args: string[]) {
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  stdio.transport = serverSide satisfies Transport;
  const before = process.stdin.listeners("end");
  await start(...args);
  const client = new Client({ name: "editor", version: "0" });
  await client.connect(clientSide);
  cleanups.push(async () => {
    await client.close();
    for (const listener of process.stdin.listeners("end")) {
      if (!before.includes(listener)) process.stdin.removeListener("end", listener as () => void);
    }
  });
  const { tools } = await client.listTools();
  return {
    tools: tools.map((tool) => tool.name),
    /** What the process sees when the MCP client goes away. */
    hangUp: () => {
      for (const listener of process.stdin.listeners("end")) {
        if (!before.includes(listener)) (listener as () => void)();
      }
    },
    call: () => client.callTool({ name: "list_enterprises", arguments: {} }),
  };
}

describe("login and logout", () => {
  it("signs in from a terminal and keeps other instances' logins", async () => {
    await save({ accessToken: "older" });
    vi.stubEnv("INFRACODEBASE_TOKEN", "token-env");
    await signIn({ code: "code" }, "INFRACODEBASE_TOKEN is still set");
    expect(output).toContain("Signed in as dev@example.test.");
    expect(exitCode).toBeUndefined();
    expect(await logins()).toMatchObject({
      [origin]: { accessToken: "signed-in" },
      "https://other.example": other,
    });
    expect((await stat(credentialPath)).mode & 0o777).toBe(0o600);
  });

  it("exits with an error when declined, and keeps the login there was", async () => {
    await save();
    await signIn({ error: "access_denied" }, "Error:");
    expect(exitCode).toBe(1);
    expect(await logins()).toMatchObject({ [origin]: { accessToken: "saved" } });
  });

  it("signs out of this instance only", async () => {
    await save();
    await start("logout");
    await vi.waitFor(() => expect(output).toContain("To sign in, run"));
    expect(output).toContain("Signed out of");
    expect(oauthRequests).toContain("revoke");
    expect(await logins()).toEqual({ "https://other.example": other });

    output = "";
    await start("logout");
    await vi.waitFor(() => expect(output).toContain("You weren't signed in"));
  });

  it("stays signed in when signing out can't be confirmed", async () => {
    await save();
    revokeStatus = 503;
    await start("logout");
    await vi.waitFor(() => expect(exitCode).toBe(1));
    expect(await logins()).toHaveProperty([origin]);
  });
});

describe("starting the server", () => {
  it.each([
    ["the environment", "token-env", ["start"]],
    ["a flag, over the environment", "token-flag", ["start", "--token", "token-flag"]],
  ])("uses a token from %s and leaves the saved login alone", async (_, token, args) => {
    await save({ expiresAt: 1 });
    vi.stubEnv("INFRACODEBASE_TOKEN", "token-env");
    const { tools, call } = await connect(...args);
    expect(tools).not.toContain("sign_in");
    expect(await call()).not.toHaveProperty("isError", true);
    expect([...apiTokens]).toEqual([token]);
    expect(oauthRequests).toEqual([]);
    expect(await logins()).toMatchObject({ [origin]: { accessToken: "saved" } });
  });

  it("reports a rejected token without falling back to a browser sign-in", async () => {
    vi.stubEnv("INFRACODEBASE_TOKEN", "token-revoked");
    const { tools, call } = await connect("start");
    expect(tools).not.toContain("sign_in");
    expect(await call()).toMatchObject({ isError: true });
    expect(oauthRequests).toEqual([]);
  });

  it("uses a saved login as it is", async () => {
    await save();
    const { call } = await connect("start");
    expect(await call()).not.toHaveProperty("isError", true);
    expect([...apiTokens]).toEqual(["saved"]);
    expect(oauthRequests).toEqual([]);
  });

  it("renews an expired login without asking the user", async () => {
    await save({ expiresAt: 1 });
    const { call } = await connect("start");
    expect(await call()).not.toHaveProperty("isError", true);
    expect(oauthRequests).toEqual(["token"]);
    expect(await logins()).toMatchObject({
      [origin]: { accessToken: "renewed", refreshToken: "next" },
      "https://other.example": other,
    });
  });
});

describe("starting the server signed out", () => {
  const files = () => readdir(path.dirname(credentialPath));
  const windows = () => readFile(path.join(directory, "windows"), "utf8").catch(() => "");

  /** Put a browser on the PATH that approves whatever it is asked to open. */
  beforeEach(async () => {
    const bin = path.join(directory, "bin");
    await mkdir(bin);
    const browser = `#!${process.execPath}
require("node:fs").appendFileSync(${JSON.stringify(path.join(directory, "windows"))}, "window\\n");
const request = new URL(process.argv[2]).searchParams;
fetch(request.get("redirect_uri") + "?code=code&state=" + request.get("state"));
`;
    for (const name of ["open", "xdg-open"]) {
      await writeFile(path.join(bin, name), browser, { mode: 0o755 });
    }
    vi.stubEnv("PATH", bin);
    vi.stubEnv("DISPLAY", ":0");
    const remote = ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY", "CODESPACES", "REMOTE_CONTAINERS"];
    for (const name of remote) vi.stubEnv(name, undefined);
  });

  it("opens the browser in the first call that needs it, then finishes that call", async () => {
    const { tools, call } = await connect("start");
    expect(tools).toContain("sign_in");
    expect(await windows()).toBe("");
    expect(await call()).not.toHaveProperty("isError", true);
    expect(await windows()).toBe("window\n");
    expect(await logins()).toMatchObject({ [origin]: { accessToken: "signed-in" } });
    // The only enterprise is settled too, as `login` does.
    expect(await readFile(path.join(path.dirname(credentialPath), "settings.json"), "utf8")).toContain("ent-1");
  });

  it("hands over the link with --no-open, and stops listening when the client goes away", async () => {
    const { call, hangUp } = await connect("start", "--no-open");
    const result = await call();
    expect(result).toMatchObject({ isError: true });
    const text = JSON.stringify(result.content);
    expect(text).toContain("/mcp/authorize");
    expect(await windows()).toBe("");
    const callback = new URL(/http[^\s"\\]+authorize[^\s"\\]+/.exec(text)![0]).searchParams.get("redirect_uri")!;
    expect((await fetch(callback)).status).toBe(400); // Listening, and refuses a bare visit.
    hangUp();
    await vi.waitFor(() => expect(fetch(callback)).rejects.toThrow());
    await vi.waitFor(async () => expect(await files()).toEqual([]));
  });
});
