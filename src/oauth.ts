import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const REFRESH_SKEW_MS = 60_000;
const REFRESH_RETRY_DELAYS_MS = [100, 300];
const LOGIN_TIMEOUT_MS = 5 * 60_000;
const LOCK_TIMEOUT_MS = 10_000;
const STALE_LOCK_MS = 30_000;
const LOCK_HEARTBEAT_MS = 5_000;
const OAUTH_FETCH_TIMEOUT_MS = 8_000;

interface StoredCredential {
  clientId: string;
  resource: string;
  accessToken: string;
  refreshToken: string;
  refreshRecoveryKey?: string;
  expiresAt: number;
  /** Scopes the user approved. Missing on logins saved by older versions. */
  scopes?: string[];
  /** Set at sign-in and kept through renewals. Missing on logins saved by older versions. */
  loginId?: string;
}

interface CredentialFile {
  version: 1;
  instances: Record<string, StoredCredential>;
}

interface TokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  /** Space-separated scopes the user approved, which may be fewer than requested. */
  scope?: string;
}

interface OAuthErrorBody {
  error?: string;
  error_description?: string;
}

class OAuthResponseError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly oauthError?: string
  ) {
    super(message);
    this.name = "OAuthResponseError";
  }
}

export type AuthSessionErrorKind = "missing" | "expired" | "transient" | "local";

/** A local OAuth-session failure that callers can distinguish from API connectivity failures. */
export class AuthSessionError extends Error {
  constructor(
    readonly kind: AuthSessionErrorKind,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = "AuthSessionError";
  }
}

/** A browser sign-in that opened but ended without a login. */
export class LoginEndedError extends Error {
  constructor(
    readonly reason: "declined" | "timed_out" | "stopped" | "failed",
    message: string
  ) {
    super(message);
    this.name = "LoginEndedError";
  }
}

interface RegistrationResponse {
  client_id: string;
}

export interface OAuthOptions {
  credentialPath?: string;
  fetch?: typeof fetch;
  now?: () => number;
}

export interface LoginOptions extends OAuthOptions {
  openBrowser?: (url: string) => Promise<void>;
  onAuthorizationUrl?: (url: string) => void;
  timeoutMs?: number;
  /** Stop waiting for the browser and close the callback listener. */
  signal?: AbortSignal;
}

function instanceOrigin(apiUrl: string): string {
  return new URL(apiUrl).origin;
}

function resourceUrl(apiUrl: string): string {
  return new URL(apiUrl).toString().replace(/\/$/, "");
}

export function defaultCredentialPath(): string {
  const configRoot = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(configRoot, "infracodebase", "credentials.json");
}

async function readCredentialFile(filePath: string): Promise<CredentialFile> {
  try {
    const value = JSON.parse(await fs.readFile(filePath, "utf8")) as Partial<CredentialFile>;
    if (value.version !== 1 || !value.instances || typeof value.instances !== "object") {
      throw new Error("unsupported credential file");
    }
    return value as CredentialFile;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { version: 1, instances: {} };
    }
    throw new AuthSessionError(
      "local",
      `Could not read InfraCodebase credentials at ${filePath}. Run \`infracodebase login\` again.`,
      { cause: error }
    );
  }
}

export async function ensureCredentialDirectory(filePath: string): Promise<void> {
  const directory = path.dirname(filePath);
  await fs.mkdir(path.dirname(directory), { recursive: true });
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await fs.chmod(directory, 0o700);
}

async function writeCredentialFile(filePath: string, value: CredentialFile): Promise<void> {
  await ensureCredentialDirectory(filePath);
  const temporaryPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    await fs.writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(temporaryPath, filePath);
    await fs.chmod(filePath, 0o600);
  } finally {
    await fs.unlink(temporaryPath).catch(() => undefined);
  }
}

async function withCredentialLock<T>(filePath: string, operation: () => Promise<T>): Promise<T> {
  const lockPath = `${filePath}.lock`;
  const startedAt = Date.now();
  await ensureCredentialDirectory(filePath);

  while (true) {
    const ownerId = randomUrlSafe();
    try {
      const handle = await fs.open(lockPath, "wx", 0o600);
      await handle.writeFile(ownerId);
      const heartbeat = setInterval(() => {
        void fs
          .readFile(lockPath, "utf8")
          .then((owner) =>
            owner === ownerId ? fs.utimes(lockPath, new Date(), new Date()) : undefined
          )
          .catch(() => undefined);
      }, LOCK_HEARTBEAT_MS);
      heartbeat.unref();
      try {
        return await operation();
      } finally {
        clearInterval(heartbeat);
        await handle.close();
        const owner = await fs.readFile(lockPath, "utf8").catch(() => null);
        if (owner === ownerId) await fs.unlink(lockPath).catch(() => undefined);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const stat = await fs.stat(lockPath).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs > STALE_LOCK_MS) {
        const staleOwner = await fs.readFile(lockPath, "utf8").catch(() => null);
        const currentStat = await fs.stat(lockPath).catch(() => null);
        const currentOwner = await fs.readFile(lockPath, "utf8").catch(() => null);
        if (
          staleOwner !== null &&
          staleOwner === currentOwner &&
          currentStat &&
          Date.now() - currentStat.mtimeMs > STALE_LOCK_MS
        ) {
          const stalePath = `${lockPath}.stale.${process.pid}.${randomUrlSafe(6)}`;
          await fs.rename(lockPath, stalePath).catch(() => undefined);
          await fs.unlink(stalePath).catch(() => undefined);
        }
        continue;
      }
      if (Date.now() - startedAt >= LOCK_TIMEOUT_MS) {
        throw new AuthSessionError(
          "local",
          "InfraCodebase credentials are busy. Wait a moment and try again."
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

async function responseJson<T>(response: Response, action: string): Promise<T> {
  const body = (await response.json().catch(() => null)) as (OAuthErrorBody & T) | null;
  if (!response.ok) {
    const detail = terminalSafe(
      body?.error_description || body?.error || `HTTP ${response.status}`
    );
    throw new OAuthResponseError(`${action} failed: ${detail}`, response.status, body?.error);
  }
  return body as T;
}

function isRetryableRefreshError(error: unknown): boolean {
  if (!(error instanceof OAuthResponseError)) return true;
  return error.status === 408 || error.status === 425 || error.status === 429 || error.status >= 500;
}

function requiresNewLogin(error: unknown): boolean {
  if (!(error instanceof OAuthResponseError)) return false;
  return (
    error.oauthError === "invalid_grant" ||
    error.oauthError === "invalid_client" ||
    error.oauthError === "invalid_resource" ||
    error.oauthError === "inactive_user" ||
    (error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429)
  );
}

async function pause(milliseconds: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function refreshCredential(
  apiUrl: string,
  credential: StoredCredential,
  fetchImpl: typeof fetch,
  now: () => number
): Promise<StoredCredential> {
  const response = await fetchImpl(`${instanceOrigin(apiUrl)}/api/mcp/oauth/token`, {
    method: "POST",
    signal: AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: credential.refreshToken,
      refresh_recovery_key: credential.refreshRecoveryKey || "",
      client_id: credential.clientId,
      resource: credential.resource,
    }),
  });
  const tokens = await responseJson<TokenResponse>(response, "Refreshing the session");
  return {
    ...credential,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    refreshRecoveryKey: randomUrlSafe(),
    expiresAt: now() + tokens.expires_in * 1000,
  };
}

async function refreshCredentialWithRetry(
  apiUrl: string,
  credential: StoredCredential,
  fetchImpl: typeof fetch,
  now: () => number
): Promise<StoredCredential> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= REFRESH_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      return await refreshCredential(apiUrl, credential, fetchImpl, now);
    } catch (error) {
      lastError = error;
      if (!isRetryableRefreshError(error) || attempt === REFRESH_RETRY_DELAYS_MS.length) break;
      await pause(REFRESH_RETRY_DELAYS_MS[attempt]);
    }
  }
  throw lastError;
}

/**
 * Browser login only works where the browser and server share a machine. Cloud
 * agents such as Devin run the server on their own VM, so point them at a token.
 */
function missingLoginMessage(origin: string, apiUrl: string): string {
  return `No InfraCodebase login found for ${origin}. Run \`infracodebase login --api-url ${apiUrl}\` on this machine. In a cloud agent such as Devin, set INFRACODEBASE_TOKEN to a personal access token from ${origin}/settings/tokens instead.`;
}

/**
 * Hand out the saved access token, refreshing it when it is about to expire.
 * Pass `rejected` with a token the API just refused to refresh even though its
 * expiry looks fine, for example when this computer's clock runs behind.
 */
export type AccessTokenProvider = (options?: { rejected?: string }) => Promise<string>;

export function createStoredOAuthTokenProvider(
  apiUrl: string,
  options: OAuthOptions = {}
): AccessTokenProvider {
  const filePath = options.credentialPath ?? defaultCredentialPath();
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const origin = instanceOrigin(apiUrl);

  const isCurrent = (credential: StoredCredential, rejected: string | undefined) =>
    credential.accessToken !== rejected && credential.expiresAt > now() + REFRESH_SKEW_MS;

  return async ({ rejected } = {}) => {
    const initial = (await readCredentialFile(filePath)).instances[origin];
    if (!initial) {
      throw new AuthSessionError(
        "missing",
        missingLoginMessage(origin, apiUrl)
      );
    }
    if (isCurrent(initial, rejected)) return initial.accessToken;

    return withCredentialLock(filePath, async () => {
      for (;;) {
        const credentials = await readCredentialFile(filePath);
        let current = credentials.instances[origin];
        if (!current) {
          throw new AuthSessionError("missing", missingLoginMessage(origin, apiUrl));
        }
        // Another process may have refreshed while this one waited for the lock.
        if (isCurrent(current, rejected)) return current.accessToken;

        // Persist the recovery key before making the request. If the server
        // commits rotation but the response is lost, the next process can prove
        // it is retrying the same logical refresh operation.
        if (!current.refreshRecoveryKey) {
          current = { ...current, refreshRecoveryKey: randomUrlSafe() };
          credentials.instances[origin] = current;
          await writeCredentialFile(filePath, credentials);
        }

        let refreshed: StoredCredential | undefined;
        let failure: unknown;
        try {
          refreshed = await refreshCredentialWithRetry(apiUrl, current, fetchImpl, now);
        } catch (error) {
          failure = error;
        }

        // The lock can expire while this process is suspended, for example when a
        // laptop sleeps during the request. If a login, a logout or another
        // refresh changed the credential meanwhile, go by that one instead, and
        // never write this one over it.
        const latest = await readCredentialFile(filePath);
        if (latest.instances[origin]?.refreshToken !== current.refreshToken) continue;

        if (refreshed) {
          latest.instances[origin] = refreshed;
          await writeCredentialFile(filePath, latest);
          return refreshed.accessToken;
        }
        if (!requiresNewLogin(failure)) {
          throw new AuthSessionError(
            "transient",
            "InfraCodebase could not renew your session right now. Your login is still saved; try again in a moment.",
            { cause: failure }
          );
        }
        throw new AuthSessionError(
          "expired",
          `Your InfraCodebase session has expired. Run \`infracodebase login --api-url ${apiUrl}\` again.`,
          { cause: failure }
        );
      }
    });
  };
}

/** Changes whenever this instance's saved login does. Doesn't reveal it. */
export async function savedLoginFingerprint(apiUrl: string, filePath: string): Promise<string> {
  const file = await readCredentialFile(filePath).catch(() => undefined);
  const saved = file?.instances[instanceOrigin(apiUrl)];
  if (!saved) return "none";
  const { accessToken, refreshToken } = saved;
  return crypto.createHash("sha256").update(`${accessToken} ${refreshToken}`).digest("hex").slice(0, 16);
}

/** Which sign-in the saved login came from. Unlike the fingerprint, renewals keep it. */
export async function savedLoginId(apiUrl: string, filePath: string): Promise<string | undefined> {
  return (await readCredentialFile(filePath)).instances[instanceOrigin(apiUrl)]?.loginId;
}

/** Where apps on this computer coordinate one sign-in for an instance. */
export function signInPaths(apiUrl: string, filePath: string): { claim: string; ended: string } {
  const origin = crypto.createHash("sha256").update(instanceOrigin(apiUrl)).digest("hex");
  const claim = `${filePath}.sign-in-${origin.slice(0, 12)}`;
  return { claim, ended: `${claim}-ended` };
}

export async function logout(apiUrl: string, options: OAuthOptions = {}): Promise<boolean> {
  const filePath = options.credentialPath ?? defaultCredentialPath();
  const fetchImpl = options.fetch ?? fetch;
  const origin = instanceOrigin(apiUrl);
  return withCredentialLock(filePath, async () => {
    const credentials = await readCredentialFile(filePath);
    const credential = credentials.instances[origin];
    if (!credential) return false;

    let response: Response;
    try {
      response = await fetchImpl(`${origin}/api/mcp/oauth/revoke`, {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          token: credential.refreshToken,
          token_type_hint: "refresh_token",
          client_id: credential.clientId,
        }),
      });
      await responseJson<unknown>(response, "Signing out");
    } catch (error) {
      if (
        error instanceof OAuthResponseError &&
        (error.status === 401 ||
          error.oauthError === "invalid_grant" ||
          error.oauthError === "invalid_token")
      ) {
        delete credentials.instances[origin];
        await writeCredentialFile(filePath, credentials);
        return true;
      }
      throw new Error(
        "InfraCodebase could not finish signing you out. Your login is still saved; check your connection and try again.",
        { cause: error }
      );
    }

    delete credentials.instances[origin];
    await writeCredentialFile(filePath, credentials);
    return true;
  });
}

export async function launchBrowser(url: string): Promise<void> {
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["rundll32.exe", ["url.dll,FileProtocolHandler", url]]
        : ["xdg-open", [url]];
  const child = spawn(command, args, { detached: true, stdio: "ignore" });
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

function randomUrlSafe(bytes = 32): string {
  return crypto.randomBytes(bytes).toString("base64url");
}

function pkceChallenge(verifier: string): string {
  return crypto.createHash("sha256").update(verifier).digest("base64url");
}

function terminalSafe(value: string): string {
  let safe = "";
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f)) safe += character;
    if (safe.length >= 500) break;
  }
  return safe.slice(0, 500);
}

type CallbackPageKind = "success" | "oauth_error" | "invalid_callback";

function callbackPage(kind: CallbackPageKind): string {
  const copy = {
    success: {
      title: "Device authorized",
      message: "You can close this tab and return to your editor or terminal.",
    },
    oauth_error: {
      title: "Device not authorized",
      message: "Return to your editor or terminal for details, then try again.",
    },
    invalid_callback: {
      title: "This sign-in link is invalid",
      message: "Return to your editor or terminal and start signing in again.",
    },
  }[kind];
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${copy.title}</title>
    <style>
      :root { color-scheme: light dark; font-family: "DM Sans", ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
      * { box-sizing: border-box; }
      body { min-height: 100vh; margin: 0; display: grid; place-items: center; padding: 24px; background: hsl(0 0% 100%); color: hsl(240 10% 3.9%); }
      main { width: min(100%, 400px); padding: 40px 32px; border: 1px solid hsl(240 5.9% 90%); border-radius: 12px; background: hsl(0 0% 94%); text-align: center; }
      svg { display: block; width: 40px; height: 40px; margin: 0 auto; }
      h1 { margin: 24px 0 0; font-size: 18px; font-weight: 600; line-height: 1.4; letter-spacing: -0.01em; }
      p { margin: 8px 0 0; color: hsl(240 3.8% 46.1%); font-size: 14px; line-height: 1.5; }
      @media (prefers-color-scheme: dark) {
        body { background: hsl(210 11% 11%); color: hsl(0 0% 98%); }
        main { border-color: hsl(218 14% 25%); background: hsl(216 14% 14%); }
        p { color: hsl(210 6% 65%); }
      }
    </style>
  </head>
  <body>
    <main>
      <svg viewBox="0 0 600 600" fill="none" aria-hidden="true">
        <path d="M555.523 266.927C537.221 248.2 507.146 248.031 488.635 266.552L272.469 482.83C250.959 504.351 215.983 504.053 194.843 482.169C174.212 460.811 174.513 426.857 195.519 405.868L407.619 193.944C428.738 172.843 428.782 138.625 407.716 117.469C386.579 96.2424 352.221 96.2219 331.058 117.424L115.052 333.834C96.158 352.763 65.5004 352.806 46.5535 333.929L45.2442 332.625C27.3184 314.765 26.9347 285.86 44.3802 267.531C62.442 248.554 92.5973 248.206 111.092 266.761L326.365 482.728C347.897 504.329 382.937 504.144 404.24 482.316C425.141 460.9 424.948 426.662 403.808 405.482L192.965 194.243C171.746 172.984 171.769 138.551 193.017 117.32C214.221 96.1348 248.565 96.0886 269.825 117.217L487.523 333.569C506.55 352.478 537.636 351.728 555.994 332.169C573.227 313.809 573.122 284.936 555.523 266.927Z" stroke="currentColor" stroke-width="45" />
      </svg>
      <h1>${copy.title}</h1>
      <p>${copy.message}</p>
    </main>
  </body>
</html>`;
}

function sendCallbackPage(
  response: http.ServerResponse,
  status: number,
  kind: CallbackPageKind,
  onSent: () => void
): void {
  response.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
    "X-Content-Type-Options": "nosniff",
    Connection: "close",
  });
  response.end(callbackPage(kind), onSent);
}

function requestSignal(signal: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/**
 * The CLI's built-in client ID, when this deployment has one. Older
 * deployments answer 404, and the CLI registers itself there instead.
 */
async function builtInClientId(
  origin: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal
): Promise<string | null> {
  try {
    const response = await fetchImpl(`${origin}/api/mcp/oauth/cli`, {
      signal: requestSignal(signal),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { client_id?: unknown };
    return typeof body.client_id === "string" && body.client_id ? body.client_id : null;
  } catch {
    return null;
  }
}

async function registerClient(
  origin: string,
  redirectUri: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal
): Promise<string> {
  const response = await fetchImpl(`${origin}/api/mcp/oauth/register`, {
    method: "POST",
    signal: requestSignal(signal),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "InfraCodebase CLI",
      client_uri: "https://github.com/onwardplatforms/infracodebase-mcp",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  return (await responseJson<RegistrationResponse>(response, "Registering the CLI")).client_id;
}

export async function login(apiUrl: string, options: LoginOptions = {}): Promise<void> {
  const origin = instanceOrigin(apiUrl);
  const resource = resourceUrl(apiUrl);
  const filePath = options.credentialPath ?? defaultCredentialPath();
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const state = randomUrlSafe();
  const verifier = randomUrlSafe(48);

  let resolveCallback!: (value: { code: string; state: string }) => void;
  let rejectCallback!: (reason: Error) => void;
  const callback = new Promise<{ code: string; state: string }>((resolve, reject) => {
    resolveCallback = resolve;
    rejectCallback = reject;
  });
  // The browser can answer before the wait below starts. Unhandled, that
  // rejection would end a running MCP server.
  callback.catch(() => undefined);

  const server = http.createServer((request, response) => {
    // Any program on this computer can call this port, and an error thrown here
    // would end a running MCP server.
    const target = request.url || "/";
    if (!URL.canParse(target, "http://127.0.0.1")) {
      response.writeHead(400).end("Bad request");
      return;
    }
    const callbackUrl = new URL(target, "http://127.0.0.1");
    if (callbackUrl.pathname !== "/oauth/callback") {
      response.writeHead(404).end("Not found");
      return;
    }
    const returnedState = callbackUrl.searchParams.get("state") || "";
    const code = callbackUrl.searchParams.get("code") || "";
    const oauthError = callbackUrl.searchParams.get("error");
    if (returnedState !== state) {
      sendCallbackPage(response, 400, "invalid_callback", () => undefined);
      return;
    }
    if (oauthError) {
      const description = terminalSafe(
        callbackUrl.searchParams.get("error_description") || oauthError
      );
      sendCallbackPage(
        response,
        400,
        "oauth_error",
        () =>
          rejectCallback(
            new LoginEndedError(oauthError === "access_denied" ? "declined" : "failed", description)
          )
      );
      return;
    }
    if (!code) {
      sendCallbackPage(
        response,
        400,
        "invalid_callback",
        () => rejectCallback(new Error("The OAuth callback was missing a valid code or state."))
      );
      return;
    }
    sendCallbackPage(
      response,
      200,
      "success",
      () => resolveCallback({ code, state: returnedState })
    );
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Could not start OAuth callback.");
    const redirectUri = `http://127.0.0.1:${address.port}/oauth/callback`;
    const clientId =
      (await builtInClientId(origin, fetchImpl, options.signal)) ??
      (await registerClient(origin, redirectUri, fetchImpl, options.signal));
    // Whoever asked may have gone while that was in flight. Don't open a browser for nobody.
    if (options.signal?.aborted) throw new LoginEndedError("stopped", "Login was stopped.");
    const authorizationUrl = new URL("/mcp/authorize", origin);
    authorizationUrl.search = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      resource,
      scope: "read execute",
      state,
      code_challenge: pkceChallenge(verifier),
      code_challenge_method: "S256",
    }).toString();

    const authorizationUrlString = authorizationUrl.toString();
    options.onAuthorizationUrl?.(authorizationUrlString);
    await (options.openBrowser ?? launchBrowser)(authorizationUrlString).catch(() => undefined);
    const timeoutMs = options.timeoutMs ?? LOGIN_TIMEOUT_MS;
    let timeout: NodeJS.Timeout | undefined;
    const stop = () => rejectCallback(new LoginEndedError("stopped", "Login was stopped."));
    if (options.signal?.aborted) stop();
    options.signal?.addEventListener("abort", stop, { once: true });
    const result = await Promise.race([
      callback,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () =>
            reject(
              new LoginEndedError(
                "timed_out",
                "Login timed out. Run `infracodebase login` to try again."
              )
            ),
          timeoutMs
        );
      }),
    ]).finally(() => {
      if (timeout) clearTimeout(timeout);
      options.signal?.removeEventListener("abort", stop);
    });

    const tokenResponse = await fetchImpl(`${origin}/api/mcp/oauth/token`, {
      method: "POST",
      signal: AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: result.code,
        redirect_uri: redirectUri,
        client_id: clientId,
        resource,
        code_verifier: verifier,
      }),
    });
    const tokens = await responseJson<TokenResponse>(tokenResponse, "Completing login");
    await withCredentialLock(filePath, async () => {
      const credentials = await readCredentialFile(filePath);
      credentials.instances[origin] = {
        clientId,
        resource,
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token,
        refreshRecoveryKey: randomUrlSafe(),
        expiresAt: now() + tokens.expires_in * 1000,
        scopes: tokens.scope?.split(/\s+/).filter(Boolean),
        loginId: crypto.randomUUID(),
      };
      await writeCredentialFile(filePath, credentials);
    });
    // An earlier decline is answered now. Left behind, it would count again after a sign-out.
    await fs.rm(signInPaths(apiUrl, filePath).ended, { force: true }).catch(() => undefined);
  } finally {
    // close() waits for every open socket, and browsers keep spare connections
    // to the callback port open, so drop them or login never returns.
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
  }
}
