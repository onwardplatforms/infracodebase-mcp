import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { InfracodebaseClient } from "./client.js";
import { chosenEnterpriseResolver } from "./enterprise-choice.js";
import { inferScope, type GroupedTool } from "./grouped.js";
import { createStoredOAuthTokenProvider, login } from "./oauth.js";
import { forgetContext, rememberContext, session } from "./session-context.js";
import { saveEnterprise } from "./settings.js";
import { canOpenBrowser, enableSignIn, noteFilledIn, SignInClaim, SignInSession, type SignInOptions } from "./sign-in.js";

/** A stand-in instance: OAuth endpoints plus an API that records what it received. */
let instance: http.Server;
let apiUrl: string;
let received: string[];
let validTokens: Set<string>;
let issued: number;
let refresh: { status: number; body: unknown };
let directory: string;
let credentialPath: string;
const cleanups: Array<() => unknown> = [];

beforeEach(async () => {
  received = [];
  validTokens = new Set();
  issued = 0;
  refresh = { status: 400, body: { error: "invalid_grant" } };
  directory = await mkdtemp(path.join(os.tmpdir(), "infracodebase-sign-in-test-"));
  credentialPath = path.join(directory, "config", "credentials.json");
  instance = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const send = (status: number, value: unknown) =>
      response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
    if (request.url === "/api/mcp/oauth/cli") return send(200, { client_id: "infracodebase-cli" });
    if (request.url === "/api/mcp/oauth/token") {
      if (body.includes("grant_type=refresh_token")) return send(refresh.status, refresh.body);
      const token = `access-${++issued}`;
      validTokens.add(token);
      return send(200, { access_token: token, refresh_token: "refresh", expires_in: 3600 });
    }
    received.push(`${request.method} ${request.url}`);
    const token = request.headers.authorization?.replace("Bearer ", "") ?? "";
    if (!validTokens.has(token)) return send(401, { message: "Unauthorized" });
    return send(200, { ok: true });
  });
  await new Promise<void>((resolve) => instance.listen(0, "127.0.0.1", resolve));
  apiUrl = `http://127.0.0.1:${(instance.address() as AddressInfo).port}/api/v1`;
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  instance.closeAllConnections();
  await new Promise((resolve) => instance.close(resolve));
  await rm(directory, { recursive: true });
});

function callback(url: string, result: Record<string, string> = { code: "code" }): string {
  const request = new URL(url).searchParams;
  const target = new URL(request.get("redirect_uri")!);
  target.search = new URLSearchParams({ ...result, state: request.get("state")! }).toString();
  return target.toString();
}
const approve = async (url: string) => void (await fetch(callback(url)));
const decline = async (url: string) => void (await fetch(callback(url, { error: "access_denied" })));

/** One editor: an MCP client connected to a server with a read, a write and a two-write tool. */
async function editor(options: Partial<SignInOptions> = {}) {
  const openBrowser = vi.fn(options.openBrowser ?? approve);
  const session = new SignInSession({
    apiUrl,
    credentialPath,
    canOpenBrowser: () => true,
    claimGraceMs: 10,
    ...options,
    openBrowser,
  });
  const api = new InfracodebaseClient({
    baseUrl: apiUrl,
    getAccessToken: session.getAccessToken,
    authKind: "oauth",
  });
  const server = new McpServer({ name: "test", version: "0" });
  enableSignIn(server, session, new Set());
  const done = { content: [{ type: "text" as const, text: "done" }] };
  server.registerTool("read", {}, async () => {
    await api.getMe();
    return done;
  });
  server.registerTool("write", {}, async () => {
    await api.callManifestResource("POST", "/things", {}, { a: 1 });
    return done;
  });
  server.registerTool("write_twice", {}, async () => {
    await api.callManifestResource("POST", "/first", {}, { a: 1 });
    validTokens.clear(); // Access is revoked between the two steps.
    await api.callManifestResource("POST", "/second", {}, { a: 1 });
    return done;
  });
  server.registerTool("swallows_errors", {}, async () => {
    await api.getMe().catch(() => undefined);
    await api.getMe().catch(() => undefined);
    return { content: [{ type: "text" as const, text: "This repo is not linked." }] };
  });
  server.registerTool("write_to_remembered", {}, async () => {
    noteFilledIn(); // As the tools do when the agent names no workspace.
    await api.callManifestResource("POST", "/workspaces/ws_old/things", {}, { a: 1 });
    return done;
  });
  server.registerTool("offline", {}, async () => done);
  // Like the real catalog, whose tools publish the shape of their results.
  server.registerTool(
    "typed_write",
    { inputSchema: { id: z.string() }, outputSchema: { summary: z.string() } },
    async () => {
      await api.callManifestResource("POST", "/typed", {}, { a: 1 });
      return { ...done, structuredContent: { summary: "done" } };
    }
  );
  const client = new Client({ name: "editor", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  // Clients check results against these schemas once they have listed the tools.
  await client.listTools();
  cleanups.push(async () => {
    await session.close();
    await client.close();
  });
  const call = async (name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) => {
    const result = await client.callTool({ name, arguments: args }, undefined, { signal });
    return {
      isError: result.isError === true,
      text: (result.content as Array<{ text: string }>).map((part) => part.text).join("\n"),
    };
  };
  return { call, openBrowser, session, api, server };
}

async function saveLogin(accessToken: string, expiresAt: number, loginId?: string) {
  await mkdir(path.dirname(credentialPath), { recursive: true });
  const { origin } = new URL(apiUrl);
  await writeFile(
    credentialPath,
    JSON.stringify({
      version: 1,
      instances: {
        [origin]: { clientId: "c", resource: apiUrl, accessToken, refreshToken: "r", expiresAt, loginId },
      },
    })
  );
}
const claims = async () =>
  (await readdir(path.dirname(credentialPath))).filter((name) => /\.sign-in-.*\.json$/.test(name));

describe("sign-in on first use", () => {
  it("signs in and continues the same call, sending a write exactly once", async () => {
    const { call, openBrowser } = await editor();
    expect(await call("write")).toEqual({ isError: false, text: "done" });
    expect(received).toEqual(["POST /api/v1/things"]);
    expect(await call("read")).toMatchObject({ isError: false });
    expect(openBrowser).toHaveBeenCalledTimes(1);
    expect(await claims()).toEqual([]);
  });

  it("never opens a browser with a working login, for a tool that needs none, or outside a tool", async () => {
    const { call, openBrowser, api } = await editor();
    expect(await call("offline")).toMatchObject({ isError: false });
    await expect(api.getMe()).rejects.toMatchObject({ kind: "missing" });
    validTokens.add("saved");
    await saveLogin("saved", Date.now() + 3_600_000);
    expect(await call("read")).toMatchObject({ isError: false });
    expect(openBrowser).not.toHaveBeenCalled();
  });

  it("renews an expired session silently, and signs in only when renewal is refused", async () => {
    await saveLogin("old", 1);
    validTokens.add("renewed");
    refresh = { status: 200, body: { access_token: "renewed", refresh_token: "r2", expires_in: 3600 } };
    const { call, openBrowser } = await editor();
    expect(await call("read")).toMatchObject({ isError: false });
    expect(openBrowser).not.toHaveBeenCalled();

    await saveLogin("old", 1);
    refresh = { status: 400, body: { error: "invalid_grant" } };
    expect(await call("read")).toMatchObject({ isError: false });
    expect(openBrowser).toHaveBeenCalledTimes(1);
  });

  it("does not ask for a sign-in when renewal fails because the service is down", async () => {
    await saveLogin("old", 1);
    refresh = { status: 503, body: {} };
    const { call, openBrowser } = await editor();
    expect((await call("read")).text).toContain("Your login is still saved");
    expect(openBrowser).not.toHaveBeenCalled();
  });

  it("shares one browser window between concurrent calls and between editors", async () => {
    const slowly = async (url: string) => void setTimeout(() => void approve(url), 100);
    const first = await editor({ openBrowser: slowly });
    const second = await editor({ openBrowser: slowly });
    const results = await Promise.all([
      first.call("read"),
      first.call("write"),
      second.call("read"),
      second.call("read"),
    ]);
    expect(results.every((result) => !result.isError)).toBe(true);
    expect(first.openBrowser.mock.calls.length + second.openBrowser.mock.calls.length).toBe(1);
    expect(received.filter((line) => line.startsWith("POST"))).toHaveLength(1);
  });

  it("takes over a sign-in left behind by an app that crashed", async () => {
    const waiting = await editor({ openBrowser: async () => undefined, callWaitMs: 50 });
    await waiting.call("read");
    const [claim] = await claims();
    await waiting.session.close();
    expect(await claims()).toEqual([]);
    const file = path.join(path.dirname(credentialPath), claim);
    await writeFile(file, JSON.stringify({ startedAt: 1, host: "other", pid: 1, url: "http://127.0.0.1:1/" }));
    await utimes(file, new Date(0), new Date(0));
    const { call, openBrowser } = await editor();
    expect(await call("read")).toMatchObject({ isError: false });
    expect(openBrowser).toHaveBeenCalledTimes(1);
  });

  it("joins the newer sign-in, without a second window, after stalling past its claim", async () => {
    let link = "";
    const newer = await editor({ openBrowser: async (url) => void (link = url) });
    let next: ReturnType<typeof newer.call> | undefined;
    const stalled = await editor({
      // Its claim goes stale and is taken over while it is still preparing.
      fetch: (async (input: string, init?: RequestInit) => {
        if (!next && String(input).endsWith("/oauth/cli")) {
          const [claim] = await claims();
          await utimes(path.join(path.dirname(credentialPath), claim), new Date(0), new Date(0));
          next = newer.call("read");
          await vi.waitFor(() => expect(link).not.toBe(""));
        }
        return fetch(input, init);
      }) as typeof fetch,
    });
    const write = stalled.call("write");
    await vi.waitFor(() => expect(link).not.toBe(""));
    await new Promise((resolve) => setTimeout(resolve, 300));
    await approve(link);
    expect(await next).toMatchObject({ isError: false });
    expect(await write).toMatchObject({ isError: false });
    expect(stalled.openBrowser).not.toHaveBeenCalled();
    expect(received.filter((line) => line.startsWith("POST"))).toHaveLength(1);
    expect(issued).toBe(1);
    expect(await claims()).toEqual([]);
  });

  it("tries for itself when another app quits before its sign-in had a link", async () => {
    await mkdir(path.dirname(credentialPath), { recursive: true });
    const { call, openBrowser, session } = await editor();
    const prefix = (session as unknown as { claimPath: string }).claimPath;
    const other = new SignInClaim(prefix);
    await other.take();
    const waiting = call("read");
    await new Promise((resolve) => setTimeout(resolve, 50));
    await other.release();
    expect(await waiting).toMatchObject({ isError: false });
    expect(openBrowser).toHaveBeenCalledTimes(1);
  });

  it("continues when a terminal login finishes while another app's sign-in is still open", async () => {
    const owner = await editor({ openBrowser: async () => undefined, callWaitMs: 50 });
    await owner.call("read");
    const follower = await editor({ callWaitMs: 5_000 });
    const waiting = follower.call("read");
    await new Promise((resolve) => setTimeout(resolve, 100));
    validTokens.add("terminal");
    await saveLogin("terminal", Date.now() + 3_600_000);
    expect(await waiting).toMatchObject({ isError: false });
  });

  it("stays closed after the user declines, until sign_in is called", async () => {
    const answers = [decline, approve];
    const { call, openBrowser } = await editor({ openBrowser: (url) => answers.shift()!(url) });
    expect(await call("write")).toMatchObject({
      isError: true,
      text: expect.stringMatching(/cancelled.*call sign_in.*made no changes/s),
    });
    expect((await call("write")).text).toContain("cancelled");
    expect(openBrowser).toHaveBeenCalledTimes(1);
    expect(received).toEqual([]);
    expect(await call("sign_in")).toMatchObject({ isError: false });
    expect(await call("write")).toMatchObject({ isError: false });
    expect(received).toEqual(["POST /api/v1/things"]);
  });

  it("does not reopen the browser after the sign-in itself times out", async () => {
    const { call, openBrowser } = await editor({
      openBrowser: async () => undefined,
      attemptTimeoutMs: 30,
    });
    expect((await call("read")).text).toContain("timed out");
    expect((await call("read")).text).toContain("timed out");
    expect(openBrowser).toHaveBeenCalledTimes(1);
  });

  it("stops waiting before the client gives up, and never sends the abandoned write", async () => {
    let link = "";
    const { call, openBrowser } = await editor({
      openBrowser: async (url) => void (link = url),
      callWaitMs: 50,
    });
    const waiting = await call("write");
    expect(waiting).toMatchObject({ isError: true });
    expect(waiting.text).toContain(link);
    await approve(link);
    await vi.waitFor(async () => expect(await claims()).toEqual([]));
    expect(received).toEqual([]);
    expect(await call("write")).toMatchObject({ isError: false });
    expect(received).toEqual(["POST /api/v1/things"]);
    expect(openBrowser).toHaveBeenCalledTimes(1);
  });

  it("drops a call the client cancels, and keeps the sign-in open for the next one", async () => {
    let link = "";
    const { call, openBrowser } = await editor({ openBrowser: async (url) => void (link = url) });
    const cancel = new AbortController();
    const cancelled = call("write", {}, cancel.signal);
    await vi.waitFor(() => expect(link).not.toBe(""));
    cancel.abort();
    await expect(cancelled).rejects.toThrow();
    const next = call("read");
    await approve(link);
    expect(await next).toMatchObject({ isError: false });
    expect(received).toEqual(["GET /api/v1/me"]);
    expect(openBrowser).toHaveBeenCalledTimes(1);
  });

  it("warns instead of inviting a blind retry when a change had already been made", async () => {
    const answers = [approve, decline];
    const { call } = await editor({ openBrowser: (url) => answers.shift()!(url) });
    const result = await call("write_twice");
    expect(result.isError).toBe(true);
    expect(result.text).toContain("may already have made some changes");
    expect(result.text).not.toContain("made no changes");
    expect(received.filter((line) => line === "POST /api/v1/first")).toHaveLength(1);
  });

  it("replaces a revoked login whose saved expiry has not passed, and respects a decline", async () => {
    await saveLogin("revoked", Date.now() + 3_600_000);
    const answers = [decline, approve];
    const { call, openBrowser } = await editor({ openBrowser: (url) => answers.shift()!(url) });
    expect((await call("read")).text).toContain("cancelled");
    expect((await call("read")).text).toContain("cancelled");
    expect(openBrowser).toHaveBeenCalledTimes(1);
    expect(await call("sign_in")).toMatchObject({ isError: false });
    expect(await call("read")).toMatchObject({ isError: false });
    expect(openBrowser).toHaveBeenCalledTimes(2);
  });

  it("reports the sign-in even when a tool hides the failed request, waiting only once", async () => {
    const { call, openBrowser } = await editor({ openBrowser: decline });
    const result = await call("swallows_errors");
    expect(result.text).toContain("cancelled");
    expect(result.text).not.toContain("not linked");
    expect(openBrowser).toHaveBeenCalledTimes(1);
  });

  it("does not open a browser when the instance can't be reached", async () => {
    instance.closeAllConnections();
    const { call, openBrowser } = await editor({
      fetch: (async () => {
        throw new TypeError("fetch failed");
      }) as typeof fetch,
    });
    expect((await call("read")).text).toContain("could not start");
    expect(openBrowser).not.toHaveBeenCalled();
  });
});

describe("review findings", () => {
  it("delivers the sign-in message for tools that publish an output schema", async () => {
    const { call } = await editor({ canOpenBrowser: () => false });
    const result = await call("typed_write", { id: "1" });
    expect(result).toMatchObject({ isError: true });
    expect(result.text).toContain("/mcp/authorize");
  });

  it("does not send a write cancelled while the session was being renewed", async () => {
    await saveLogin("old", 1);
    validTokens.add("renewed");
    let renewing = false;
    const { call } = await editor({
      fetch: (async () => {
        renewing = true;
        await new Promise((resolve) => setTimeout(resolve, 100));
        return Response.json({ access_token: "renewed", refresh_token: "r2", expires_in: 3600 });
      }) as typeof fetch,
    });
    const cancel = new AbortController();
    const write = call("write", {}, cancel.signal);
    await vi.waitFor(() => expect(renewing).toBe(true));
    cancel.abort();
    await expect(write).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(received).toEqual([]);
    expect(await call("write")).toMatchObject({ isError: false });
  });

  it("respects a decline in every app, until the user asks in any of them", async () => {
    const first = await editor({ openBrowser: decline });
    await first.call("read");
    const second = await editor();
    expect((await second.call("read")).text).toContain("cancelled");
    expect(second.openBrowser).not.toHaveBeenCalled();
    expect(await second.call("sign_in")).toMatchObject({ isError: false });
    expect(await first.call("read")).toMatchObject({ isError: false });
    expect(first.openBrowser).toHaveBeenCalledTimes(1);
  });

  it("does not hold an old decline against a session that expires later", async () => {
    const { call } = await editor({ openBrowser: decline });
    await call("read");
    await new Promise((resolve) => setTimeout(resolve, 10));
    await saveLogin("expired-later", 1);
    const later = await editor();
    expect(await later.call("read")).toMatchObject({ isError: false });
    expect(later.openBrowser).toHaveBeenCalledTimes(1);
  });

  it("takes over when the app it was waiting on crashes", async () => {
    await mkdir(path.dirname(credentialPath), { recursive: true });
    const { call, openBrowser, session } = await editor();
    const { claimPath } = session as unknown as { claimPath: string };
    const file = `${claimPath}.crashed.json`;
    const claim = { startedAt: 1, host: os.hostname(), pid: process.pid, url: "http://127.0.0.1:1/", browserOpened: true };
    await writeFile(file, JSON.stringify(claim));
    const waiting = call("read");
    await new Promise((resolve) => setTimeout(resolve, 50));
    await writeFile(file, JSON.stringify({ ...claim, pid: spawnSync(process.execPath, ["-e", ""]).pid }));
    expect(await waiting).toMatchObject({ isError: false });
    expect(openBrowser).toHaveBeenCalledTimes(1);
  });

  it("does not open a browser after the client has quit", async () => {
    let asked = false;
    const { call, openBrowser, session } = await editor({
      fetch: (async (input: string, init?: RequestInit) => {
        asked = true;
        await new Promise((resolve) => setTimeout(resolve, 100));
        return fetch(input, { ...init, signal: undefined });
      }) as typeof fetch,
    });
    void call("read").catch(() => undefined);
    await vi.waitFor(() => expect(asked).toBe(true));
    await session.close();
    expect(openBrowser).not.toHaveBeenCalled();
    expect(await claims()).toEqual([]);
  });

  it("finishes another app's sign-in from one whose own had timed out", async () => {
    let link = "";
    const timedOut = await editor({ openBrowser: async () => undefined, attemptTimeoutMs: 30 });
    expect((await timedOut.call("read")).text).toContain("timed out");
    const other = await editor({ openBrowser: async (url) => void (link = url), callWaitMs: 100 });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await other.call("sign_in");
    const result = await timedOut.call("sign_in", { callback_url: callback(link) });
    expect(result).toMatchObject({ isError: false });
  });

  it("releases its own waiting call when a login is saved from a terminal", async () => {
    let opened = false;
    const { call } = await editor({
      openBrowser: async () => void (opened = true),
      callWaitMs: 5_000,
    });
    const waiting = call("read");
    await vi.waitFor(() => expect(opened).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    validTokens.add("terminal");
    await saveLogin("terminal", Date.now() + 3_600_000);
    expect(await waiting).toMatchObject({ isError: false });
    await vi.waitFor(async () => expect(await claims()).toEqual([]));
  });

  it("keeps the link out of the error that tools log", async () => {
    const { session, api } = await editor({ canOpenBrowser: () => false });
    let logged = "";
    const result = await session.runTool(undefined, async () => {
      await api.getMe().catch((error: Error) => (logged = error.message));
      return { content: [] };
    });
    expect(logged).toContain("needs to sign in");
    expect(logged).not.toContain("http");
    expect(JSON.stringify(result.content)).toContain("/mcp/authorize");
  });

  it("clears what it remembers when a login is replaced, but not at the first one", async () => {
    const onLoginReplaced = vi.fn();
    const { call } = await editor({ onLoginReplaced });
    await call("read");
    expect(onLoginReplaced).not.toHaveBeenCalled();
    validTokens.clear();
    expect(await call("read")).toMatchObject({ isError: false });
    expect(onLoginReplaced).toHaveBeenCalledTimes(1);
  });

  it("clears it when another editor signs in as someone else, before the next tool runs", async () => {
    const remembered = { enterprise: "first account's" as string | undefined };
    const idle = await editor({ onLoginReplaced: () => (remembered.enterprise = undefined) });
    await idle.call("read");
    validTokens.clear(); // The login ends while this editor is idle.
    const other = await editor();
    expect(await other.call("read")).toMatchObject({ isError: false });
    // Even a tool that sends nothing sees the change, so no argument is filled in from before.
    expect(await idle.call("offline")).toMatchObject({ isError: false });
    expect(remembered.enterprise).toBeUndefined();
    expect(idle.openBrowser).toHaveBeenCalledTimes(1);
  });

  it("clears again after a call that was still running as the previous account", async () => {
    const remembered = { workspace: undefined as string | undefined };
    let answer = () => {};
    const { call, server, api } = await editor({
      onLoginReplaced: () => (remembered.workspace = undefined),
    });
    server.registerTool("slow_read", {}, async () => {
      await api.getMe();
      await new Promise<void>((resolve) => (answer = resolve));
      remembered.workspace = "the first account's";
      return { content: [] };
    });
    await call("read");
    const slow = call("slow_read");
    await vi.waitFor(() => expect(received).toHaveLength(2));
    await login(apiUrl, { credentialPath, openBrowser: approve }); // The old login still works.
    await call("read");
    answer();
    await slow;
    expect(remembered.workspace).toBeUndefined();
  });

  it("never sends the previous account's workspace with a new login", async () => {
    const { call, openBrowser } = await editor();
    await call("read");
    validTokens.clear();
    received = [];
    const stopped = await call("write_to_remembered");
    expect(stopped).toMatchObject({ isError: true });
    expect(stopped.text).toContain("run this tool again");
    expect(stopped.text).toContain("made no changes");
    expect(received).toEqual(["POST /api/v1/workspaces/ws_old/things"]); // Refused, never repeated.
    expect(await call("write_to_remembered")).toMatchObject({ isError: false });
    expect(openBrowser).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["the workspace of this repository", () => {
      rememberContext({ workspace: { id: "ws_old", name: "Old" } });
      const tool = { selectors: { scope: { workspace: "" } }, inputSchema: { properties: { workspace_id: {} } } };
      inferScope(tool as unknown as GroupedTool, {});
    }],
    ["the saved enterprise", async (client: InfracodebaseClient) => {
      const settingsPath = path.join(directory, "settings.json");
      await saveEnterprise(apiUrl, { id: "ent_old" }, settingsPath);
      await chosenEnterpriseResolver({ apiUrl, authKind: "oauth", client, settingsPath })();
    }],
  ])("stops when the tools themselves filled in %s", async (_what, fillIn) => {
    cleanups.push(forgetContext);
    await saveLogin("revoked", Date.now() + 3_600_000);
    const { call, server, api } = await editor();
    server.registerTool("filled_in", {}, async () => {
      await fillIn(api);
      await api.getMe();
      return { content: [] };
    });
    expect((await call("filled_in")).text).toContain("remembered from before");
  });

  it("notices a login that lands while the call waits for another app to renew", async () => {
    for (const token of ["a", "b"]) validTokens.add(token);
    await saveLogin("a", Date.now() + 3_600_000, "first");
    const { call } = await editor();
    await call("read");
    await saveLogin("a", 1, "first");
    const lock = `${credentialPath}.lock`;
    await writeFile(lock, "another app");
    const waiting = call("write_to_remembered");
    await new Promise((resolve) => setTimeout(resolve, 200));
    await saveLogin("b", Date.now() + 3_600_000, "second");
    await rm(lock);
    expect(await waiting).toMatchObject({ isError: true });
    expect(received).toEqual(["GET /api/v1/me"]);
  });

  it("never lets a late answer for the previous account reach another call", async () => {
    cleanups.push(forgetContext);
    let answer = () => {};
    const { call, server, api } = await editor({ onLoginReplaced: forgetContext });
    server.registerTool("slow_context", {}, async () => {
      await api.getMe();
      await new Promise<void>((resolve) => (answer = resolve));
      rememberContext({ workspace: { id: "ws_old", name: "Old" } });
      // Still running, so nothing has cleaned up after it yet.
      return { content: [{ type: "text", text: String(session.workspace?.id) }] };
    });
    await call("read");
    const slow = call("slow_context");
    await vi.waitFor(() => expect(received).toHaveLength(2));
    await login(apiUrl, { credentialPath, openBrowser: approve });
    await call("read");
    answer();
    expect((await slow).text).toBe("undefined");
  });

  it("stops when an enterprise looked up earlier in the call belongs to the previous account", async () => {
    const { call, server, api } = await editor();
    await call("read");
    server.registerTool("look_up", {}, async () => {
      const client = { listEnterprises: async () => ({ data: [{ id: "ent_old" }] }) };
      await chosenEnterpriseResolver({
        apiUrl,
        authKind: "oauth",
        client: client as unknown as InfracodebaseClient,
        settingsPath: path.join(directory, "settings.json"),
      })();
      await login(apiUrl, { credentialPath, openBrowser: approve });
      await api.getMe();
      return { content: [] };
    });
    expect((await call("look_up")).text).toContain("remembered from before");
    expect(received).toHaveLength(1);
  });

  it("does the same in an editor that just started with a revoked login", async () => {
    await saveLogin("revoked", Date.now() + 3_600_000);
    const { call } = await editor();
    expect(await call("write_to_remembered")).toMatchObject({ isError: true });
    expect(received).toHaveLength(1);
  });

  it("keeps what it remembers when another editor only renews the login", async () => {
    const onLoginReplaced = vi.fn();
    const { call } = await editor({ onLoginReplaced });
    await call("read");
    const file = JSON.parse(await readFile(credentialPath, "utf8"));
    file.instances[new URL(apiUrl).origin].expiresAt = 1;
    await writeFile(credentialPath, JSON.stringify(file));
    validTokens.add("renewed");
    refresh = { status: 200, body: { access_token: "renewed", refresh_token: "r2", expires_in: 3600 } };
    const other = await editor();
    expect(await other.call("read")).toMatchObject({ isError: false });
    expect(await call("read")).toMatchObject({ isError: false });
    expect(other.openBrowser).not.toHaveBeenCalled();
    expect(onLoginReplaced).not.toHaveBeenCalled();
  });

  it("clears it too when the user approves after the call gave up", async () => {
    let link = "";
    const onLoginReplaced = vi.fn();
    await saveLogin("first", Date.now() + 3_600_000);
    validTokens.add("first");
    const { call } = await editor({
      onLoginReplaced,
      callWaitMs: 100,
      openBrowser: async (url) => void (link = url),
    });
    await call("read");
    validTokens.clear();
    expect(await call("read")).toMatchObject({ isError: true });
    expect(onLoginReplaced).not.toHaveBeenCalled();
    await approve(link);
    await vi.waitFor(async () => expect(await claims()).toEqual([]));
    expect(await call("read")).toMatchObject({ isError: false });
    expect(await call("read")).toMatchObject({ isError: false });
    expect(onLoginReplaced).toHaveBeenCalledTimes(1);
  });

  it("does not open a browser for a call cancelled while renewal was being refused", async () => {
    await saveLogin("old", 1);
    let renewing = false;
    const { call, openBrowser } = await editor({
      fetch: (async (input: string, init?: RequestInit) => {
        renewing = true;
        await new Promise((resolve) => setTimeout(resolve, 100));
        return fetch(input, init);
      }) as typeof fetch,
    });
    const cancel = new AbortController();
    const read = call("read", {}, cancel.signal);
    await vi.waitFor(() => expect(renewing).toBe(true));
    cancel.abort();
    await expect(read).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(openBrowser).not.toHaveBeenCalled();
  });

  it("does not take over with a window nobody is waiting for", async () => {
    const owner = await editor({ openBrowser: async () => undefined, callWaitMs: 750 });
    await owner.call("read");
    const follower = await editor({ callWaitMs: 750 });
    expect(await follower.call("read")).toMatchObject({ isError: true });
    await owner.session.close();
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(follower.openBrowser).not.toHaveBeenCalled();
    expect(await follower.call("read")).toMatchObject({ isError: false });
  });

  it("can always be asked to sign in, even past a decline dated in the future", async () => {
    const first = await editor({ openBrowser: decline });
    await first.call("read");
    const { endedPath } = first.session as unknown as { endedPath: string };
    const record = JSON.parse(await readFile(endedPath, "utf8"));
    await writeFile(endedPath, JSON.stringify({ ...record, at: Date.now() + 600_000 }));
    expect(await (await editor()).call("sign_in")).toMatchObject({ isError: false });
  });

  it("keeps respecting a decline when another instance's login changes", async () => {
    await (await editor({ openBrowser: decline })).call("read");
    await writeFile(
      credentialPath,
      JSON.stringify({
        version: 1,
        instances: {
          "https://other.example": { clientId: "c", resource: "r", accessToken: "a", refreshToken: "r", expiresAt: 1 },
        },
      })
    );
    const { call, openBrowser } = await editor();
    expect((await call("read")).text).toContain("cancelled");
    expect(openBrowser).not.toHaveBeenCalled();
  });

  it("does not have every waiting app repeat a sign-in that failed", async () => {
    const brokenExchange = (async (input: string, init?: RequestInit) =>
      String(input).endsWith("/token")
        ? Response.json({ error: "server_error" }, { status: 500 })
        : fetch(input, init)) as typeof fetch;
    const slowApprove = async (url: string) => {
      setTimeout(() => void approve(url), 200);
    };
    const apps = await Promise.all(
      [1, 2, 3].map(() => editor({ fetch: brokenExchange, openBrowser: slowApprove }))
    );
    const results = await Promise.all(apps.map((app) => app.call("read")));
    expect(results.every(({ text }) => text.includes("did not finish"))).toBe(true);
    // The app that tried says why.
    expect(results.filter(({ text }) => text.includes("server_error"))).toHaveLength(1);
    expect(apps.flatMap((app) => app.openBrowser.mock.calls)).toHaveLength(1);
  });

  it("still opens the browser when the link can't be shared with other apps", async () => {
    const publish = vi.spyOn(SignInClaim.prototype, "publish").mockRejectedValue(new Error("ENOSPC"));
    try {
      const { call } = await editor({ callWaitMs: 1_000 });
      expect(await call("read")).toMatchObject({ isError: false });
    } finally {
      publish.mockRestore();
    }
  });

  it("signs in again when asked to, if the saved login was revoked elsewhere", async () => {
    await saveLogin("revoked", Date.now() + 3_600_000);
    const direct = new InfracodebaseClient({
      baseUrl: apiUrl,
      getAccessToken: createStoredOAuthTokenProvider(apiUrl, { credentialPath }),
      authKind: "oauth",
    });
    const { call, openBrowser } = await editor({
      describeUser: async () => (await direct.getMe()) && "ada@example.test",
    });
    expect((await call("sign_in")).text).toContain("as ada@example.test");
    expect(openBrowser).toHaveBeenCalledTimes(1);
  });

  it("forgets a decline once the user has signed in, even after signing out again", async () => {
    const answers = [decline, approve];
    const declined = await editor({ openBrowser: (url) => answers.shift()!(url) });
    await declined.call("read");
    await login(apiUrl, { credentialPath, openBrowser: approve }); // From a terminal.
    await rm(credentialPath);
    const later = await editor();
    expect(await later.call("read")).toMatchObject({ isError: false });
    expect(later.openBrowser).toHaveBeenCalledTimes(1);

    // The editor where it was declined knows too.
    await rm(credentialPath);
    expect(await declined.call("read")).toMatchObject({ isError: false });
    expect(declined.openBrowser).toHaveBeenCalledTimes(2);
  });

  it("says which account signed in", async () => {
    const { call } = await editor({ describeUser: async () => "ada@example.test" });
    expect((await call("sign_in")).text).toContain("as ada@example.test");
  });
});

describe("without a browser on this computer", () => {
  const linkIn = (text: string) => text.match(/http\S+\/mcp\/authorize\S+/)![0];

  it("returns the link at once and finishes with the address the user copies back", async () => {
    const { call, openBrowser } = await editor({ canOpenBrowser: () => false });
    const first = await call("write");
    expect(first).toMatchObject({ isError: true });
    expect(first.text).toContain("INFRACODEBASE_TOKEN");
    const link = linkIn(first.text);
    expect(await call("sign_in", { callback_url: callback(link) })).toMatchObject({ isError: false });
    expect(await call("write")).toMatchObject({ isError: false });
    expect(received).toEqual(["POST /api/v1/things"]);
    expect(openBrowser).not.toHaveBeenCalled();
  });

  it("still mentions a token after nobody finished the sign-in", async () => {
    const { call } = await editor({ canOpenBrowser: () => false, attemptTimeoutMs: 50 });
    await call("read");
    await vi.waitFor(async () => {
      const { text } = await call("read");
      expect(text).toContain("timed out");
      expect(text).toContain("INFRACODEBASE_TOKEN");
    });
  });

  it("finishes from a second editor that shares the sign-in", async () => {
    const owner = await editor({ canOpenBrowser: () => false });
    const link = linkIn((await owner.call("read")).text);
    const other = await editor({ canOpenBrowser: () => false });
    expect(linkIn((await other.call("read")).text)).toBe(link);
    expect(await other.call("sign_in", { callback_url: callback(link) })).toMatchObject({
      isError: false,
    });
    expect(await owner.call("read")).toMatchObject({ isError: false });
  });

  it("GUI follower of a headless owner gets the link at once, not a claim that a window is open", async () => {
    const owner = await editor({ canOpenBrowser: () => false });
    const link = linkIn((await owner.call("read")).text);
    const follower = await editor({ callWaitMs: 2_000 });
    const started = Date.now();
    const result = await follower.call("read");
    expect(linkIn(result.text)).toBe(link);
    expect(result.text).not.toContain("browser window is open");
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  it("gives the link at once to a remote user whose sign-in window opened elsewhere", async () => {
    const owner = await editor({ openBrowser: async () => undefined, callWaitMs: 50 });
    await owner.call("read");
    const remote = await editor({ canOpenBrowser: () => false });
    expect((await remote.call("read")).text).toContain("Give them this link");
  });

  it("asks for a new link when the app that opened the sign-in is gone", async () => {
    await mkdir(path.dirname(credentialPath), { recursive: true });
    const { call } = await editor({ canOpenBrowser: () => false });
    const link = linkIn((await call("read")).text);
    const [claim] = await claims();
    const dead = new URL(link);
    dead.searchParams.set("redirect_uri", "http://127.0.0.1:1/oauth/callback");
    const other = await editor({ canOpenBrowser: () => false });
    await writeFile(
      path.join(path.dirname(credentialPath), claim),
      JSON.stringify({ startedAt: 1, host: "other", pid: 1, url: dead.href, browserOpened: false })
    );
    const result = await other.call("sign_in", { callback_url: callback(dead.href) });
    expect(result.text).toContain("no longer listening");
  });

  it("only passes on an address that belongs to the open sign-in", async () => {
    const { call } = await editor({ canOpenBrowser: () => false });
    const link = linkIn((await call("read")).text);
    const good = new URL(callback(link));
    const otherHost = new URL(good);
    otherHost.host = new URL(apiUrl).host;
    const otherState = new URL(good);
    otherState.searchParams.set("state", "someone-else");
    for (const value of ["not a url", otherHost.href, otherState.href, `${good.origin}/other`]) {
      expect((await call("sign_in", { callback_url: value })).text).toContain("doesn't belong");
    }
    expect(received).toEqual([]);
    expect(await call("sign_in", { callback_url: good.href })).toMatchObject({ isError: false });
  });

  it("falls back to the link when the browser fails to open", async () => {
    const { call } = await editor({
      openBrowser: async () => {
        throw new Error("no xdg-open");
      },
    });
    expect((await call("read")).text).toContain("Give them this link");
  });

  it("recognizes sessions where a browser would open out of sight", () => {
    expect(canOpenBrowser({}, "darwin", false)).toBe(true);
    expect(canOpenBrowser({}, "win32", false)).toBe(true);
    expect(canOpenBrowser({ DISPLAY: ":0" }, "linux", false)).toBe(true);
    expect(canOpenBrowser({ WSL_DISTRO_NAME: "Ubuntu" }, "linux", false)).toBe(true);
    expect(canOpenBrowser({}, "linux", false)).toBe(false);
    expect(canOpenBrowser({ SSH_CONNECTION: "x" }, "darwin", false)).toBe(false);
    expect(canOpenBrowser({ DISPLAY: ":0" }, "linux", true)).toBe(false);
  });
});

it("keeps the sign-in claim private to the user", async () => {
  const { call } = await editor({ canOpenBrowser: () => false });
  await call("read");
  const [claim] = await claims();
  const file = path.join(path.dirname(credentialPath), claim);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  const saved = await readFile(file, "utf8");
  expect(Object.keys(JSON.parse(saved)).sort()).toEqual([
    "browserOpened",
    "host",
    "pid",
    "startedAt",
    "url",
  ]);
});
