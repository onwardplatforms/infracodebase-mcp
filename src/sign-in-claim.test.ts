import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SignInClaim } from "./sign-in.js";

let directory: string;
let prefix: string;
beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), "infracodebase-claim-test-"));
  prefix = path.join(directory, "credentials.json.sign-in-abc");
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await fs.rm(directory, { recursive: true });
});

const claimant = () => new SignInClaim(prefix, 10);
const claimFiles = async () => (await fs.readdir(directory)).filter((name) => name.endsWith(".json"));
const expireAll = async () => {
  for (const name of await claimFiles()) await fs.utimes(path.join(directory, name), new Date(0), new Date(0));
};
const links = async () => (await SignInClaim.live(prefix)).map((claim) => claim.url);

/** Suspend the next `operation` after its caller's checks have passed, and run `meanwhile` before it lands. */
function suspend(operation: "rename" | "utimes" | "unlink", meanwhile: () => Promise<void>) {
  const real = fs[operation].bind(fs) as (...args: unknown[]) => Promise<void>;
  vi.spyOn(fs, operation as "unlink").mockImplementationOnce(async (...args: unknown[]) => {
    await meanwhile();
    return real(...args);
  });
}

/** `a` opened a sign-in, stalled, and `b` took over with its own link. */
async function takenOver() {
  const [a, b] = [claimant(), claimant()];
  await a.take();
  const takeOver = async () => {
    await expireAll();
    expect(await b.take()).toBe(true);
    await b.publish({ url: "http://b/", browserOpened: true });
  };
  return { a, b, takeOver };
}

describe("claiming a sign-in", () => {
  it("has one winner, fresh or after a crash", async () => {
    for (let round = 0; round < 5; round += 1) {
      const racers = Array.from({ length: 8 }, () => claimant());
      const won = await Promise.all(racers.map((racer) => racer.take()));
      expect(won.filter(Boolean)).toHaveLength(1);
      expect(await claimFiles()).toHaveLength(1);
      await expireAll(); // The winner crashes.
    }
  });

  it("lets the next process in as soon as the owner's process is gone", async () => {
    await claimant().take();
    expect(await claimant().take()).toBe(false);
    const file = path.join(directory, (await claimFiles())[0]);
    const { pid } = spawnSync(process.execPath, ["-e", ""]);
    await fs.writeFile(file, JSON.stringify({ ...JSON.parse(await fs.readFile(file, "utf8")), pid }));
    expect(await claimant().take()).toBe(true);
  });

  it("only trusts a missing process ID from its own computer", async () => {
    await claimant().take();
    const file = path.join(directory, (await claimFiles())[0]);
    const { pid } = spawnSync(process.execPath, ["-e", ""]);
    const claim = { ...JSON.parse(await fs.readFile(file, "utf8")), pid, host: "another-machine" };
    await fs.writeFile(file, JSON.stringify(claim));
    expect(await claimant().take()).toBe(false);
    await expireAll();
    expect(await claimant().take()).toBe(true);
  });

  it("gives an owner that just woke from sleep time to renew before taking over", async () => {
    await claimant().take();
    await expireAll();
    const waking = new SignInClaim(prefix, 200).take();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const now = new Date();
    await fs.utimes(path.join(directory, (await claimFiles())[0]), now, now);
    expect(await waking).toBe(false);
  });

  it("steps back when suspended between its check and creating its file", async () => {
    const [a, b] = [claimant(), claimant()];
    suspend("rename", async () => {
      expect(await b.take()).toBe(true);
      await b.publish({ url: "http://b/", browserOpened: true });
    });
    expect(await a.take()).toBe(false);
    expect(await links()).toEqual(["http://b/"]);
  });

  it("waits for a lapsed claim once, not at every later sign-in", async () => {
    await claimant().take();
    const minuteAgo = new Date(Date.now() - 60_000);
    await fs.utimes(path.join(directory, (await claimFiles())[0]), minuteAgo, minuteAgo);
    const next = claimant();
    expect(await next.take()).toBe(true);
    await next.release();
    expect(await claimFiles()).toEqual([]);
  });

  it("clears what a crash left behind after a day, and nothing being written now", async () => {
    await fs.writeFile(`${prefix}.old.json.tmp`, "{");
    await fs.utimes(`${prefix}.old.json.tmp`, new Date(0), new Date(0));
    await fs.writeFile(`${prefix}.new.json.tmp`, "{");
    await claimant().take();
    const left = (await fs.readdir(directory)).filter((name) => name.endsWith(".tmp"));
    expect(left).toEqual([`${path.basename(prefix)}.new.json.tmp`]);
  });

  it("is given up when the process exits", async () => {
    const before = process.listeners("exit");
    await claimant().take();
    const added = process.listeners("exit").filter((listener) => !before.includes(listener));
    expect(added).toHaveLength(1);
    added[0](0);
    process.removeListener("exit", added[0]);
    expect(await claimFiles()).toEqual([]);
  });
});

describe("an owner that resumes after another took over", () => {
  it("learns it lost the claim, and leaves the new one alone", async () => {
    const { a, takeOver } = await takenOver();
    await takeOver();
    expect(await a.publish({ url: "http://a/" })).toBe(false);
    await a.release();
    expect(await links()).toEqual(["http://b/"]);
  });

  it("can't overwrite the new claim when suspended inside publish", async () => {
    const { a, b, takeOver } = await takenOver();
    suspend("rename", takeOver);
    await a.publish({ url: "http://a/", browserOpened: true });
    // Both sign-ins are really open. The newer one is the one others join.
    expect(await links()).toEqual(expect.arrayContaining(["http://a/", "http://b/"]));
    await b.release();
    expect(await links()).toEqual(["http://a/"]);
    await a.release();
    expect(await claimFiles()).toEqual([]);
  });

  it("can't remove the new claim when suspended inside release", async () => {
    const { a, takeOver } = await takenOver();
    suspend("unlink", takeOver);
    await a.release();
    expect(await links()).toEqual(["http://b/"]);
    expect(await claimant().take()).toBe(false);
  });

  it("can't keep the new claim alive once its owner crashes", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { a, b, takeOver } = await takenOver();
    let resumed = false;
    suspend("utimes", async () => {
      await takeOver();
      resumed = true;
    });
    vi.advanceTimersByTime(5_000);
    vi.useRealTimers();
    await vi.waitFor(() => expect(resumed).toBe(true));
    clearInterval((b as unknown as { heartbeat: NodeJS.Timeout }).heartbeat);
    await a.release();
    await expireAll();
    expect(await links()).toEqual([]);
  });

  it("leaves the new claim alone when it exits", async () => {
    const { a, takeOver } = await takenOver();
    await takeOver();
    a.releaseSync();
    expect(await links()).toEqual(["http://b/"]);
  });

  it("renews its own claim when nobody took over", async () => {
    const { a } = await takenOver();
    await expireAll();
    expect(await a.publish({ url: "http://a/" })).toBe(true);
    expect(await links()).toEqual(["http://a/"]);
  });
});
