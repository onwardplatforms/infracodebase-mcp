/**
 * Sign-in on first use: when a tool call needs a login that is missing or can
 * no longer be renewed, open the same browser sign-in as `infracodebase login`
 * and let the call continue once it finishes.
 *
 * Sign-in happens while a request waits for its access token, before that
 * request is sent. Nothing is replayed afterwards, so a write can't run twice,
 * and a call that stops waiting never sends its request later.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import { existsSync, promises as fs, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  AuthSessionError,
  createStoredOAuthTokenProvider,
  defaultCredentialPath,
  ensureCredentialDirectory,
  savedLoginFingerprint,
  savedLoginId,
  signInPaths,
  launchBrowser,
  login,
  LoginEndedError,
  type AccessTokenProvider,
} from "./oauth.js";

/** Under the 60 seconds many MCP clients allow a tool call. */
const CALL_WAIT_MS = 45_000;
/** Company SSO with MFA can take a while, and a remote user has to copy links. */
const ATTEMPT_TIMEOUT_MS = 10 * 60_000;
const CLAIM_HEARTBEAT_MS = 5_000;
const CLAIM_STALE_MS = 30_000;
const CLAIM_POLL_MS = 250;
/** Longer than a heartbeat, so an owner waking from sleep gets to renew first. */
const CLAIM_GRACE_MS = CLAIM_HEARTBEAT_MS + 1_000;
const CLAIM_ATTEMPTS = 20;
const CLAIM_BACKOFF_MS = 50;
const CLAIM_ABANDONED_MS = 24 * 60 * 60_000;

interface ToolCall {
  signal?: AbortSignal;
  /** A change was sent and not refused, so running the tool again may repeat it. */
  mayHaveChanged: boolean;
  /** The user has approved access, so wait for the result even without a browser here. */
  approved?: boolean;
  /** When this call stops waiting for sign-in, however many requests need one. */
  waitUntil?: number;
  /** Set once sign-in did not finish, so later requests in the call don't wait again. */
  error?: SignInRequiredError;
  /** Which login this call last used, counted by SignInSession. */
  login: number;
  /** Whether that is still the login in use. */
  isCurrent: () => boolean;
  /** It fills in an enterprise or workspace the agent left out, remembered under that login. */
  filledIn?: boolean;
  /** Requests that got past sign-in, not counting ones sent again after a refusal. */
  requests: number;
  /** Different logins answered parts of it. */
  mixed?: boolean;
}

const activeToolCall = new AsyncLocalStorage<ToolCall>();

/** Record that the current tool call sent a change the API did not refuse. */
export function noteChangeSent(): void {
  const call = activeToolCall.getStore();
  if (call) call.mayHaveChanged = true;
}

/** Record that the current tool call uses an enterprise or workspace remembered for this login. */
export function noteFilledIn(): void {
  const call = activeToolCall.getStore();
  if (call) call.filledIn = true;
}

/** False in a tool call whose answers came from a login that has since been replaced. */
export function answersAreCurrent(): boolean {
  return activeToolCall.getStore()?.isCurrent() ?? true;
}

/** Sign-in is needed and did not finish within this tool call. */
export class SignInRequiredError extends Error {
  /**
   * What to tell the agent. It can hold the sign-in link, which stays out of
   * `message` because tools write failed lookups to the client's log.
   */
  readonly guidance: string;

  constructor(message: string, options?: ErrorOptions & { guidance?: string }) {
    super(message, options);
    this.guidance = options?.guidance ?? message;
    this.name = "SignInRequiredError";
  }
}

/** Whether a browser opened from this process would appear in front of the user. */
export function canOpenBrowser(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  inContainer: boolean = existsSync("/.dockerenv")
): boolean {
  if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return false;
  if (env.CODESPACES || env.REMOTE_CONTAINERS || inContainer) return false;
  if (platform !== "linux") return true;
  return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY || env.WSL_DISTRO_NAME);
}

interface Claim {
  startedAt: number;
  /** The owning process, so its crash is noticed at once instead of by timeout. */
  host: string;
  pid: number;
  /** The sign-in link, once there is one. */
  url?: string;
  /** Whether the owner opened a window for it. Unset until it has tried. */
  browserOpened?: boolean;
}

/**
 * Files beside the credentials that say a sign-in is open, so several editors
 * on one computer share a single browser window.
 *
 * Each process writes only its own file, so one that is suspended at any point
 * and resumes later can't overwrite another's claim, or remove one being renewed. To claim, a
 * process creates its file and then looks for others. Two racing processes
 * can't both miss each other, so at most one wins. If a suspended owner comes
 * back after another took over, both files describe a sign-in that is really
 * open, and the worst outcome is a second browser window.
 *
 * A claim is dead once its process is gone, or once it stops renewing it. The
 * second covers a home folder shared between machines, and a reused process ID.
 */
export class SignInClaim {
  private readonly path: string;
  private readonly startedAt = Date.now();
  private heartbeat?: NodeJS.Timeout;
  private readonly releaseOnExit = () => this.releaseSync();

  constructor(
    private readonly prefix: string,
    private readonly graceMs = CLAIM_GRACE_MS
  ) {
    this.path = `${prefix}.${crypto.randomUUID()}.json`;
  }

  /**
   * Live claims, not mistaking sleep for a crash. When none is live but a lapsed
   * one still has a running owner, the computer probably just woke up: wait
   * `graceMs` for the owner to renew it before calling it dead.
   */
  static async settled(prefix: string, graceMs = CLAIM_GRACE_MS, except?: string): Promise<Claim[]> {
    const claims = await SignInClaim.live(prefix, except);
    if (claims.length > 0) return claims;
    if ((await SignInClaim.live(prefix, except, Infinity)).length === 0) return [];
    await new Promise((resolve) => setTimeout(resolve, graceMs));
    // Drop what is still lapsed, so the next sign-in doesn't wait for it too.
    // If that owner does come back, publishing its link writes a new file.
    await SignInClaim.removeStale(prefix, CLAIM_STALE_MS, except);
    return SignInClaim.live(prefix, except);
  }

  /** Every live claim, newest sign-in first. */
  static async live(prefix: string, except?: string, staleMs = CLAIM_STALE_MS): Promise<Claim[]> {
    const directory = path.dirname(prefix);
    const names = await fs.readdir(directory).catch(() => [] as string[]);
    const claims = await Promise.all(
      names.map(async (name): Promise<Claim | null> => {
        const file = path.join(directory, name);
        if (!file.startsWith(`${prefix}.`) || !name.endsWith(".json") || file === except) return null;
        try {
          if (await isStale(file, staleMs)) return null;
          const claim = JSON.parse(await fs.readFile(file, "utf8")) as Claim;
          return isRunning(claim) ? claim : null;
        } catch {
          return null; // Released while this was reading.
        }
      })
    );
    return claims
      .filter((claim) => claim !== null)
      .sort((a, b) => b.startedAt - a.startedAt);
  }

  /** Take the claim, or return false when another process holds it. */
  async take(): Promise<boolean> {
    for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt += 1) {
      if ((await SignInClaim.settled(this.prefix, this.graceMs, this.path)).length > 0) return false;
      await this.write({});
      if ((await SignInClaim.live(this.prefix, this.path)).length === 0) {
        this.heartbeat = setInterval(() => {
          void this.renewable()
            .then((renewable) => (renewable ? fs.utimes(this.path, new Date(), new Date()) : undefined))
            .catch(() => undefined);
        }, CLAIM_HEARTBEAT_MS);
        this.heartbeat.unref();
        process.once("exit", this.releaseOnExit);
        await SignInClaim.removeStale(this.prefix, CLAIM_ABANDONED_MS, this.path);
        return true;
      }
      // Others arrived together with this one. All step back, and go again apart.
      await fs.unlink(this.path).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, Math.random() * CLAIM_BACKOFF_MS));
    }
    return false;
  }

  /** Share the link. False when another process took over while this one was suspended. */
  async publish(details: Pick<Claim, "url" | "browserOpened">): Promise<boolean> {
    if (!(await this.renewable())) return false;
    await this.write(details);
    return true;
  }

  async release(): Promise<void> {
    clearInterval(this.heartbeat);
    await fs.unlink(this.path).catch(() => undefined);
    process.removeListener("exit", this.releaseOnExit);
  }

  /** Release while the process exits, when nothing asynchronous can run. */
  releaseSync(): void {
    clearInterval(this.heartbeat);
    rmSync(this.path, { force: true });
  }

  /** A claim that lapsed can only be renewed if nobody else has taken over. */
  private async renewable(): Promise<boolean> {
    const lapsed = await isStale(this.path).catch(() => true);
    return !lapsed || (await SignInClaim.live(this.prefix, this.path)).length === 0;
  }

  private async write(details: Pick<Claim, "url" | "browserOpened">): Promise<void> {
    const temporary = `${this.path}.tmp`;
    const claim: Claim = {
      startedAt: this.startedAt,
      host: os.hostname(),
      pid: process.pid,
      ...details,
    };
    await fs.writeFile(temporary, JSON.stringify(claim), { mode: 0o600 });
    await fs.rename(temporary, this.path);
  }

  /** Clear files left behind. At a day old that includes ones a crash left half-written. */
  private static async removeStale(prefix: string, staleMs: number, except?: string): Promise<void> {
    const directory = path.dirname(prefix);
    for (const name of await fs.readdir(directory).catch(() => [] as string[])) {
      const file = path.join(directory, name);
      if (!file.startsWith(`${prefix}.`) || file === except) continue;
      // Others come and go meanwhile. One that vanished needs no clearing.
      const stale = await isStale(file, staleMs).catch(() => false);
      if (stale) await fs.unlink(file).catch(() => undefined);
    }
  }
}

/** False only when the owner ran on this computer and is gone. */
function isRunning({ host, pid }: Claim): boolean {
  if (host !== os.hostname()) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function isStale(file: string, limit = CLAIM_STALE_MS): Promise<boolean> {
  return Date.now() - (await fs.stat(file)).mtimeMs > limit;
}

interface Attempt {
  /** The sign-in link, once known. */
  url?: string;
  browserOpened: boolean;
  /** How many calls are waiting. With none, a new window would come out of nowhere. */
  waiting: number;
  /** Resolves when the link is known or the attempt is over. Never rejects. */
  linkReady: Promise<void>;
  /** Resolves on success, rejects when the attempt ends any other way. */
  done: Promise<void>;
}

export interface SignInOptions {
  apiUrl: string;
  /** Never open a browser; hand out the link instead. */
  noOpen?: boolean;
  /** Runs after a successful sign-in, before waiting calls continue. */
  onSignedIn?: () => Promise<void>;
  /** Runs when a login is replaced while running, perhaps by another account's. */
  onLoginReplaced?: () => void;
  /** The signed-in account, to show the user. */
  describeUser?: () => Promise<string | undefined>;
  credentialPath?: string;
  fetch?: typeof fetch;
  openBrowser?: (url: string) => Promise<void>;
  canOpenBrowser?: () => boolean;
  callWaitMs?: number;
  attemptTimeoutMs?: number;
  claimGraceMs?: number;
}

const RETRY_HINT = "When the user asks to try again, call sign_in.";
const ENDED_MESSAGES = {
  failed: `The InfraCodebase sign-in did not finish. ${RETRY_HINT}`,
  declined: `The user cancelled the InfraCodebase sign-in. Don't retry on your own. ${RETRY_HINT}`,
  timed_out: `The InfraCodebase sign-in timed out before the user finished it. ${RETRY_HINT}`,
};

/**
 * How long other apps on this computer hold back after a sign-in ended. The user
 * turned the first two down. A failure only keeps waiting apps from each trying.
 */
const ENDED_SHARED_MS = { declined: 60 * 60_000, timed_out: 60 * 60_000, failed: 60_000 };

/** A sign-in that ended without a login. Shared between apps through a file. */
interface EndedRecord {
  id: string;
  reason: keyof typeof ENDED_MESSAGES;
  at: number;
  /** The login it was meant to replace. Once that changes, the record is history. */
  login: string;
}

export class SignInSession {
  private readonly stored: AccessTokenProvider;
  private readonly claimPath: string;
  private readonly endedPath: string;
  private readonly credentialPath: string;
  private readonly shutdown = new AbortController();
  private attempt?: Attempt;
  /** Why the last sign-in here ended. While set, only sign_in opens another one. */
  private ended?: string;
  /** Whether other apps can see that too. A later sign-in, in any app, removes the record. */
  private endedShared = false;
  /** The shared record the user has since overridden by asking to sign in. */
  private dismissed?: string;
  /** Whether a login has worked here, and whether it stopped working since. */
  private used = false;
  private lost = false;
  /** The saved login last seen here. Another app may replace it at any time. */
  private loginId?: string;
  /** Goes up whenever the login may have become another one. */
  private login = 0;
  /** The last token the API refused. Its saved expiry may still look fine. */
  private refused?: string;

  constructor(private readonly options: SignInOptions) {
    this.credentialPath = options.credentialPath ?? defaultCredentialPath();
    this.stored = createStoredOAuthTokenProvider(options.apiUrl, {
      credentialPath: this.credentialPath,
      fetch: options.fetch,
    });
    const paths = signInPaths(options.apiUrl, this.credentialPath);
    this.claimPath = paths.claim;
    this.endedPath = paths.ended;
  }

  /**
   * The saved access token, signing in first if a tool call needs it. Outside
   * a tool call (startup checks) this never opens a browser.
   */
  readonly getAccessToken: AccessTokenProvider = async (options) => {
    const call = activeToolCall.getStore();
    if (call?.error) throw call.error;
    if (call) failIfCancelled(call);
    this.refused = options?.rejected ?? this.refused;
    try {
      const token = await this.useLogin();
      // Renewing a session takes a moment, and the client may have given up.
      if (call) this.continueWithLogin(call, options?.rejected !== undefined);
      return token;
    } catch (error) {
      if (!needsSignIn(error)) throw error;
      this.lost = this.used;
      if (!call) throw error;
    }
    await this.signInDuring(call);
    const token = await this.useLogin();
    this.continueWithLogin(call, options?.rejected !== undefined);
    return token;
  };

  /**
   * Stop a call before it uses the last account's enterprise or workspace under
   * a new login, which could change something the agent never named.
   */
  private continueWithLogin(call: ToolCall, refused: boolean): void {
    failIfCancelled(call);
    if (call.login !== this.login) {
      if (call.filledIn) {
        fail(
          call,
          "The InfraCodebase login changed while this tool ran.",
          "The user has signed in to InfraCodebase, perhaps with another account. This tool was about to use the enterprise or workspace remembered from before, so it stopped. Call get_workspace_context, or name the enterprise and workspace, then run this tool again."
        );
      }
      // A refused request got no answer from the earlier login.
      call.mixed ||= call.requests > (refused ? 1 : 0);
      call.login = this.login;
    }
    if (!refused) call.requests += 1;
  }

  /** The saved login's token, forgetting what belonged to the login it replaced. */
  private async useLogin(): Promise<string> {
    const currentId = () => savedLoginId(this.options.apiUrl, this.credentialPath);
    // Getting a token can wait for another app to renew or replace the login.
    // Go again until both came from the same one.
    let loginId: string | undefined;
    let token: string;
    do {
      loginId = await currentId();
      token = await this.stored({ rejected: this.refused });
    } while (loginId !== (await currentId()));
    this.noticeLogin(loginId);
    this.used = true;
    this.ended = undefined;
    return token;
  }

  /**
   * The new login may be another account's. It shows as a new ID, whichever app
   * signed in. Logins saved by older versions have none, so one that stopped
   * working here counts as well.
   */
  private noticeLogin(loginId: string | undefined): void {
    if (this.lost || loginId !== this.loginId) this.login += 1;
    if (this.lost || (this.used && loginId !== this.loginId)) this.options.onLoginReplaced?.();
    this.lost = false;
    this.loginId = loginId;
  }

  /** Run a tool with sign-in available to it, and report a sign-in it could not finish. */
  async runTool(
    signal: AbortSignal | undefined,
    run: () => CallToolResult | Promise<CallToolResult>
  ): Promise<CallToolResult> {
    // Before the tool fills in an enterprise or workspace the last account used.
    await savedLoginId(this.options.apiUrl, this.credentialPath).then(
      (loginId) => loginId !== this.loginId && this.noticeLogin(loginId),
      () => undefined // The tool reports it, if it needs a login.
    );
    const call: ToolCall = {
      signal,
      mayHaveChanged: false,
      requests: 0,
      login: this.login,
      isCurrent: () => call.login === this.login,
    };
    let result: CallToolResult | undefined;
    try {
      result = await activeToolCall.run(call, async () => run());
    } catch (error) {
      if (!call.error) throw error;
    } finally {
      // Answers for an earlier login may have been remembered after it was forgotten.
      if (call.mixed || !call.isCurrent()) this.options.onLoginReplaced?.();
    }
    if (!call.error) return result as CallToolResult;

    // Tools treat some failed lookups as "not found". Whatever this one made
    // of the missing login, the login is the answer.
    const message = call.mayHaveChanged
      ? `${call.error.guidance}\n\nThis call may already have made some changes. Check what exists before running it again, and don't repeat a step that finished.`
      : `${call.error.guidance}\n\nThis call made no changes.`;
    const text = { type: "text" as const, text: message };
    if (call.mayHaveChanged && result) {
      return { ...result, isError: true, content: [text, ...result.content] };
    }
    // No structuredContent: clients check it against the tool's output schema
    // even on errors, and drop the whole result, link included, if it differs.
    return { isError: true, content: [text] };
  }

  /** The sign_in tool: try again after an ended sign-in, or finish one from another computer. */
  async signIn(callbackUrl?: string): Promise<string> {
    // What ended before now no longer counts. A decline inside the pasted
    // address is recorded after this, so it still does.
    const [ended, record] = [this.ended, await this.readEnded()];
    if (callbackUrl) {
      await this.deliverCallback(callbackUrl);
      const call = activeToolCall.getStore();
      if (call) call.approved = true;
    }
    this.dismissed = record?.id;
    if (this.ended === ended) this.ended = undefined;
    const token = await this.getAccessToken();
    const describe = async () => this.options.describeUser?.();
    const user = await describe().catch(async (error) => {
      if (!needsSignIn(error)) return undefined;
      // Access was revoked, though the saved login still looked fine.
      await this.getAccessToken({ rejected: token });
      return describe().catch(() => undefined);
    });
    return user
      ? `Signed in to InfraCodebase as ${user}. Tell the user which account this is, then continue with what they asked for.`
      : "The user is signed in to InfraCodebase. Continue with what they asked for.";
  }

  /** Stop listening for a browser. Called when the MCP client goes away. */
  async close(): Promise<void> {
    this.shutdown.abort();
    await this.attempt?.done.catch(() => undefined);
  }

  private async signInDuring(call: ToolCall): Promise<void> {
    failIfCancelled(call);
    call.waitUntil ??= Date.now() + (this.options.callWaitMs ?? CALL_WAIT_MS);
    const attempt = (this.attempt ??= this.begin());
    attempt.waiting += 1;
    const stopWaiting = new AbortController();
    const outcome = await Promise.race([
      attempt.done.then(
        () => "signed_in" as const,
        (error: unknown) => ({ error })
      ),
      // Without a browser here the user needs the link now, not after a wait.
      attempt.linkReady.then(() =>
        attempt.url && !attempt.browserOpened && !call.approved ? ("waiting" as const) : new Promise<never>(() => {})
      ),
      wait(Math.max(0, call.waitUntil - Date.now()), stopWaiting.signal).then(
        () => "waiting" as const
      ),
      aborted(call.signal, stopWaiting.signal).then(() => "cancelled" as const),
    ]).finally(() => {
      stopWaiting.abort();
      attempt.waiting -= 1;
    });

    failIfCancelled(call);
    if (outcome === "waiting") {
      fail(call, "The user needs to sign in to InfraCodebase.", waitingMessage(attempt, this.options.apiUrl));
    }
    if (typeof outcome === "object") fail(call, messageOf(outcome.error));
  }

  private begin(): Attempt {
    let linkIsReady!: () => void;
    const attempt: Attempt = {
      browserOpened: false,
      waiting: 0,
      linkReady: new Promise<void>((resolve) => (linkIsReady = resolve)),
      done: Promise.resolve(),
    };
    attempt.done = this.run(attempt, linkIsReady).finally(() => {
      linkIsReady();
      this.attempt = undefined;
    });
    // Every waiting call may have given up by the time this settles.
    attempt.done.catch(() => undefined);
    return attempt;
  }

  private async run(attempt: Attempt, linkIsReady: () => void): Promise<void> {
    while (!this.shutdown.signal.aborted) {
      const ended = await this.endedMessage();
      if (ended) throw new SignInRequiredError(ended);
      const claim = new SignInClaim(this.claimPath, this.options.claimGraceMs);
      let claimed: boolean;
      try {
        await ensureCredentialDirectory(this.credentialPath);
        claimed = await claim.take();
      } catch (error) {
        throw new SignInRequiredError(
          `InfraCodebase can't save a login on this computer (${messageOf(error)}). Check that ${this.credentialPath} can be written, or have the user set INFRACODEBASE_TOKEN.`
        );
      }
      if (claimed && (await this.open(claim, attempt, linkIsReady))) return;
      if (await this.follow(attempt, linkIsReady)) return;
      if (attempt.waiting === 0) throw new SignInRequiredError("That sign-in is no longer open.");
    }
    throw new SignInRequiredError("The MCP server stopped.");
  }

  /** Sign in from this process. False when another process has taken over. */
  private async open(
    claim: SignInClaim,
    attempt: Attempt,
    linkIsReady: () => void
  ): Promise<boolean> {
    // Ends this attempt when another process takes over, or when a login
    // arrives another way, such as `infracodebase login`.
    const superseded = new AbortController();
    const watching = new AbortController();
    let loginArrived = false;
    try {
      // Another process may have finished signing in just before the claim.
      if (await this.signedIn()) return true;
      void this.loginArrives(watching.signal).then(
        (arrived) => {
          loginArrived = arrived;
          if (arrived) superseded.abort();
        },
        () => undefined
      );
      await login(this.options.apiUrl, {
        credentialPath: this.credentialPath,
        fetch: this.options.fetch,
        signal: AbortSignal.any([this.shutdown.signal, superseded.signal]),
        timeoutMs: this.options.attemptTimeoutMs ?? ATTEMPT_TIMEOUT_MS,
        openBrowser: async (url) => {
          // This process may have stalled long enough for another to take over.
          // Join that sign-in instead of opening a second window.
          // Nor is there reason to open one when every call has been cancelled.
          // Failing to share the link is no reason to stop: this app still has it.
          const shared = await claim.publish({ url }).catch(() => true);
          if (!shared || attempt.waiting === 0) return superseded.abort();
          attempt.url = url;
          try {
            if (this.canOpen()) {
              await (this.options.openBrowser ?? launchBrowser)(url);
              attempt.browserOpened = true;
            }
          } finally {
            await claim
              .publish({ url, browserOpened: attempt.browserOpened })
              .catch(() => undefined)
              .finally(linkIsReady);
          }
        },
      });
      await this.options.onSignedIn?.().catch(() => undefined);
      return true;
    } catch (error) {
      if (superseded.signal.aborted) return loginArrived;
      if (!attempt.url) {
        // No browser opened, so the next call can safely try again.
        throw new SignInRequiredError(
          `InfraCodebase sign-in could not start: ${messageOf(error)} Check the connection to ${new URL(this.options.apiUrl).origin}, then try again.`
        );
      }
      const reason = error instanceof LoginEndedError ? error.reason : "failed";
      this.ended =
        reason === "declined" || reason === "timed_out"
          ? this.endedText(reason)
          : `The InfraCodebase sign-in did not finish: ${messageOf(error)} ${RETRY_HINT}`;
      // Before the claim is released, so an app waiting on it sees why it ended.
      this.endedShared =
        reason !== "stopped" &&
        (await this.recordEnded(reason).then(
          () => true,
          () => false
        ));
      throw new SignInRequiredError(this.ended);
    } finally {
      watching.abort();
      await claim.release();
    }
  }

  /**
   * Wait for the sign-in another process on this computer has open. False when
   * that process stopped before there was a link, so this one should try.
   */
  private async follow(attempt: Attempt, linkIsReady: () => void): Promise<boolean> {
    const changed = this.loginWatcher();
    for (;;) {
      const [claim] = await SignInClaim.settled(this.claimPath, this.options.claimGraceMs);
      if (!claim) break;
      if (claim.url && claim.browserOpened !== undefined) {
        attempt.url = claim.url;
        // A window this user can't see is no help, so give them the link.
        attempt.browserOpened = claim.browserOpened && this.canOpen();
        linkIsReady();
      }
      await wait(CLAIM_POLL_MS, this.shutdown.signal);
      if (this.shutdown.signal.aborted) throw new SignInRequiredError("The MCP server stopped.");
      if (await changed()) return true;
    }
    if (await this.signedIn()) return true;
    // Nobody is listening on that link any more.
    attempt.url = undefined;
    attempt.browserOpened = false;
    return false;
  }

  /** Why sign-in shouldn't open on its own: the user ended one, here or in another app. */
  private async endedMessage(): Promise<string | undefined> {
    // A sign-in that is open now was asked for since. Join it.
    if ((await SignInClaim.live(this.claimPath)).length > 0) return undefined;
    const record = await this.readEnded();
    // The user has signed in since, in another app, and may have signed out again.
    if (this.endedShared && !record) this.ended = undefined;
    if (this.ended) return this.ended;
    if (!record || record.id === this.dismissed) return undefined;
    // An age below zero means a clock moved, so the record can't be judged.
    const age = Date.now() - record.at;
    const holds = age >= 0 && age < ENDED_SHARED_MS[record.reason];
    return holds && record.login === (await this.savedLogin()) ? this.endedText(record.reason) : undefined;
  }

  private endedText(reason: EndedRecord["reason"]): string {
    const message = ENDED_MESSAGES[reason];
    // Without a browser here, there may be nobody to ask.
    return reason === "timed_out" && !this.canOpen()
      ? `${message} ${tokenAdvice(this.options.apiUrl)}`
      : message;
  }

  private async readEnded(): Promise<EndedRecord | undefined> {
    try {
      return JSON.parse(await fs.readFile(this.endedPath, "utf8")) as EndedRecord;
    } catch {
      return undefined;
    }
  }

  private async recordEnded(reason: EndedRecord["reason"]): Promise<void> {
    const id = crypto.randomUUID();
    const temporary = `${this.endedPath}.${id}.tmp`;
    const record: EndedRecord = { id, reason, at: Date.now(), login: await this.savedLogin() };
    await fs.writeFile(temporary, JSON.stringify(record), { mode: 0o600 });
    await fs.rename(temporary, this.endedPath);
  }

  /** Resolve true once a usable login is saved, or false when `stop` aborts. */
  private async loginArrives(stop: AbortSignal): Promise<boolean> {
    const changed = this.loginWatcher();
    while (!stop.aborted) {
      if (await changed()) return !stop.aborted;
      await wait(CLAIM_POLL_MS, stop);
    }
    return false;
  }

  /** Each call says whether the saved login changed since the last one and is usable. */
  private loginWatcher(): () => Promise<boolean> {
    let seen = this.savedLogin();
    return async () => {
      const latest = await this.savedLogin();
      if (latest === (await seen)) return false;
      try {
        if (await this.signedIn()) return true;
      } catch {
        return false; // Couldn't tell just now. Look again next time.
      }
      seen = Promise.resolve(latest);
      return false;
    };
  }

  private canOpen(): boolean {
    return !this.options.noOpen && (this.options.canOpenBrowser ?? canOpenBrowser)();
  }

  /** Tells saved logins for this instance apart. */
  private savedLogin(): Promise<string> {
    return savedLoginFingerprint(this.options.apiUrl, this.credentialPath);
  }

  private async signedIn(): Promise<boolean> {
    try {
      await this.stored({ rejected: this.refused });
      return true;
    } catch (error) {
      if (needsSignIn(error)) return false;
      throw error;
    }
  }

  /**
   * Finish a sign-in approved on another computer. There the browser is sent to
   * 127.0.0.1, which is the wrong machine, so the user copies that address back
   * and it is passed to the listener here. The code in it works once and only
   * with the verifier this process (or the one that owns the sign-in) holds.
   */
  private async deliverCallback(value: string): Promise<void> {
    const links = [this.attempt?.url, ...(await SignInClaim.live(this.claimPath)).map((c) => c.url)];
    const open = links.filter((link) => link !== undefined).map((link) => {
      const request = new URL(link).searchParams;
      return { address: new URL(request.get("redirect_uri") ?? ""), state: request.get("state") };
    });
    if (open.length === 0) {
      throw new SignInRequiredError(
        "That sign-in is no longer open. Call sign_in without callback_url to get a new link."
      );
    }
    const given = URL.canParse(value.trim()) ? new URL(value.trim()) : null;
    // Only the query is taken from the user's text. The address requested is
    // always one that a sign-in on this computer is listening on.
    const match = open.find(
      ({ address, state }) =>
        given?.origin === address.origin &&
        given.pathname === address.pathname &&
        given.searchParams.get("state") === state
    );
    if (!given || !match) {
      const { origin, pathname } = open[0].address;
      throw new SignInRequiredError(
        `That address doesn't belong to the open sign-in. Ask the user for the full address their browser ended on, starting with ${origin}${pathname}.`
      );
    }
    const expected = new URL(match.address);
    expected.search = given.search;
    try {
      const response = await fetch(expected, {
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      await response.body?.cancel();
    } catch (error) {
      throw new SignInRequiredError(
        "The app that opened that sign-in is no longer listening. Call sign_in without callback_url to get a new link.",
        { cause: error }
      );
    }
  }
}

function fail(call: ToolCall, message: string, guidance?: string): never {
  call.error ??= new SignInRequiredError(message, { guidance });
  throw call.error;
}

function failIfCancelled(call: ToolCall): void {
  if (call.signal?.aborted) fail(call, "The tool call was cancelled.");
}

function needsSignIn(error: unknown): boolean {
  return error instanceof AuthSessionError && (error.kind === "missing" || error.kind === "expired");
}

function waitingMessage(attempt: Attempt, apiUrl: string): string {
  if (!attempt.url) {
    return "InfraCodebase sign-in is still starting. Wait a moment, then run this tool again.";
  }
  const remote =
    "If their browser is on a different computer from this server, the last page won't load. Ask for that page's full address and pass it to sign_in as callback_url.";
  return attempt.browserOpened
    ? `The user needs to sign in to InfraCodebase. A browser window is open and waiting for them. Ask them to finish there, then run this tool again. If no window appeared, give them this link:\n${attempt.url}\n\n${remote}`
    : `The user needs to sign in to InfraCodebase. Give them this link, then run this tool again once they have approved access:\n${attempt.url}\n\n${remote}\n\n${tokenAdvice(apiUrl)}`;
}

function tokenAdvice(apiUrl: string): string {
  return `Where nobody can sign in, such as CI, set INFRACODEBASE_TOKEN to a token from ${new URL(apiUrl).origin}/settings/tokens instead.`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Resolve after `ms`, or as soon as `signal` aborts. */
function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish);
  });
}

/** Resolve when `signal` aborts; `cleanup` drops the listener. */
function aborted(signal: AbortSignal | undefined, cleanup: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    signal?.addEventListener("abort", () => resolve(), { once: true, signal: cleanup });
  });
}

type ToolCallback = (...args: unknown[]) => CallToolResult | Promise<CallToolResult>;

/**
 * Let every tool registered on `server` from here on sign the user in, and add
 * the sign_in tool. Call before registering the catalog.
 */
export function enableSignIn(server: McpServer, session: SignInSession, registered: Set<string>): void {
  const register = server.registerTool.bind(server) as (
    name: string,
    config: unknown,
    callback: ToolCallback
  ) => ReturnType<McpServer["registerTool"]>;
  server.registerTool = ((name: string, config: unknown, callback: ToolCallback) =>
    register(name, config, (...args) => {
      // The SDK passes the request's extras last, with or without arguments.
      const extra = args.at(-1) as { signal?: AbortSignal } | undefined;
      return session.runTool(extra?.signal, () => callback(...args));
    })) as McpServer["registerTool"];

  server.registerTool(
    "sign_in",
    {
      description:
        "Sign the user in to InfraCodebase. Other tools do this themselves, so call this only when a tool result says to: after the user asks to retry a sign-in that was cancelled or timed out, or with callback_url to finish one they approved in a browser on another computer.",
      inputSchema: {
        callback_url: z
          .string()
          .max(4096)
          .optional()
          .describe(
            "The full http://127.0.0.1 address the user's browser ended on after they approved access."
          ),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ callback_url }) => {
      try {
        return { content: [{ type: "text" as const, text: await session.signIn(callback_url) }] };
      } catch (error) {
        return { isError: true, content: [{ type: "text" as const, text: messageOf(error) }] };
      }
    }
  );
  registered.add("sign_in");
}
