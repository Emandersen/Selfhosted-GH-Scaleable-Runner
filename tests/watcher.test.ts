import { rateKey } from "../src/github.ts";
import { describe, expect, test } from "bun:test";
import { GitHub, GitHubAuthError } from "../src/github.ts";
import { LogBus } from "../src/logs.ts";
import type { Orchestrator } from "../src/orchestrator.ts";
import type { QueuedJob, Target } from "../src/types.ts";
import { branchMatches, deferrable, jobPriority, nextDelay, wants, Watcher } from "../src/watcher.ts";
import { patTokens, testStore, until } from "./helpers.ts";

describe("nextDelay", () => {
  test("backoff tiers", () => {
    expect(nextDelay(3, { remaining: null, limit: null, resetAt: null }, 0)).toBe(3000);
    expect(nextDelay(3, { remaining: 4000, limit: 5000, resetAt: 0 }, 0)).toBe(3000);
    expect(nextDelay(3, { remaining: 900, limit: 5000, resetAt: 0 }, 0)).toBe(9000);
    expect(nextDelay(3, { remaining: 100, limit: 5000, resetAt: 0 }, 0)).toBe(30000);
    expect(nextDelay(3, { remaining: 0, limit: 5000, resetAt: 60_000 }, 0)).toBe(60_000);
    expect(nextDelay(3, { remaining: 0, limit: 5000, resetAt: 1000 }, 0)).toBe(3000);
    expect(nextDelay(3, { remaining: 0, limit: 5000, resetAt: null }, 0)).toBe(30000);
  });
});

function setup() {
  let now = 1_000_000;
  const store = testStore();
  const cred = store.createCredential("c", "tok");
  const target = store.createTarget({ kind: "repo", name: "o/r", profileId: 1, credentialId: cred.id, maxConcurrency: 5, minWarm: 0, enabled: true });
  store.createTarget({ kind: "repo", name: "o/disabled", profileId: 1, credentialId: cred.id, maxConcurrency: 5, minWarm: 0, enabled: false });
  const gh = new GitHub(async () => new Response("{}"));
  let jobs: QueuedJob[] = [];
  let fail: Error | null = null;
  gh.listQueuedJobs = async (t: Target) => {
    if (fail) throw fail;
    return jobs.filter((j) => j.repo === t.name);
  };
  const dispatched: string[] = [];
  let accept = true;
  const lostHandlers: ((id: number) => void)[] = [];
  const releasedHandlers: ((id: number) => void)[] = [];
  const jobIds: (number | undefined)[] = [];
  const orch = {
    draining: false,
    stopping: false,
    dispatch: async (t: Target, jobId?: number) => {
      dispatched.push(t.name);
      jobIds.push(jobId);
      return accept;
    },
    onJobLost: (fn: (id: number) => void) => lostHandlers.push(fn),
    onJobReleased: (fn: (id: number) => void) => releasedHandlers.push(fn),
  } as unknown as Orchestrator;
  const alerts: string[] = [];
  const logs = new LogBus();
  // day-ahead price stub (#57): null = unknown
  const power = { price: null as number | null, cheapAt: null as number | null };
  const prices = { ensure: () => null, current: () => power.price, nextAtOrBelow: () => power.cheapAt, curve: () => (power.price === null ? [] : [{ start: now, eurPerMwh: power.price }]), lastError: null } as never;
  const w = new Watcher({ store, gh, orch, logs, alert: async (a) => alerts.push(a.title), tokens: patTokens(store), now: () => now, prices });
  return {
    store, gh, orch, w, logs, alerts, dispatched, target, jobIds,
    lose: (id: number) => lostHandlers.forEach((f) => f(id)),
    release: (id: number) => releasedHandlers.forEach((f) => f(id)),
    setJobs: (j: QueuedJob[]) => (jobs = j),
    setFail: (e: Error | null) => (fail = e),
    setAccept: (a: boolean) => (accept = a),
    advance: (ms: number) => (now += ms),
    power,
    now: () => now,
  };
}

const job = (id: number, labels = ["self-hosted-autoscale"]): QueuedJob => ({ id, runId: 1, name: `j${id}`, repo: "o/r", labels });

describe("GitHub rate limits (#68)", () => {
  const key = rateKey("tok");
  const polls = (c: ReturnType<typeof setup>) => {
    let n = 0;
    const orig = c.gh.listQueuedJobs;
    c.gh.listQueuedJobs = async (t, tok) => (n++, orig(t, tok));
    return () => n;
  };

  test("poll interval stretches below 20% remaining", async () => {
    const c = setup();
    const count = polls(c);
    const at = async (remaining: number, rounds: number) => {
      c.gh.rates.set(key, { remaining, limit: 5000, resetAt: c.now() + 3600_000, seenAt: c.now() });
      const before = count();
      for (let i = 0; i < rounds; i++) await c.w.tick();
      return count() - before;
    };
    await c.w.tick(); // learn which credential the target uses
    expect(await at(4000, 6)).toBe(6); // plenty: every round
    expect(await at(800, 6)).toBe(3); // < 20%: every 2nd round
    c.w.webhookReceived();
    expect(await at(800, 6)).toBe(2); // ...every 3rd with healthy webhooks
    expect(await at(100, 6)).toBe(0); // < 5% + webhooks: only webhooks deliver
    c.advance(2 * 3600_000); // webhooks went quiet, still < 5%
    expect(await at(100, 6)).toBe(2); // every 3rd round
    c.gh.rates.set(key, { remaining: 100, limit: 5000, resetAt: c.now() - 1, seenAt: c.now() - 3600_000 });
    const before = count();
    await c.w.tick();
    expect(count() - before).toBe(1); // reset passed: back to normal
    expect(c.w.status().rateLimits).toEqual([{ credentialId: c.target.credentialId, name: "c", remaining: 100, limit: 5000, resetAt: c.now() - 1, blockedUntil: null, exhaustAt: null }]);
  });

  test("secondary rate limit waits retry-after", async () => {
    const c = setup();
    const count = polls(c);
    await c.w.tick();
    c.gh.blocked.set(key, c.now() + 30_000);
    const before = count();
    await c.w.tick();
    await c.w.tick();
    expect(count()).toBe(before); // paused for this credential
    expect(c.w.status().rateLimits[0]!.blockedUntil).toBe(c.now() + 30_000);
    c.advance(31_000);
    await c.w.tick();
    expect(count()).toBe(before + 1);
  });

  test("exhaustion is projected from the recent pace", async () => {
    const c = setup();
    await c.w.tick();
    for (const r of [1000, 900, 800]) {
      c.gh.rates.set(key, { remaining: r, limit: 5000, resetAt: c.now() + 3600_000, seenAt: c.now() });
      await c.w.tick();
      c.advance(60_000);
    }
    // 100 per minute, 800 left → ~8 more minutes (before the reset)
    expect(c.w.status().rateLimits[0]!.exhaustAt).toBe(c.now() + 8 * 60_000);
    c.gh.rates.set(key, { remaining: 800, limit: 5000, resetAt: c.now() + 60_000, seenAt: c.now() });
    expect(c.w.status().rateLimits[0]!.exhaustAt).toBeNull(); // resets first
  });
});

describe("electricity price (#57)", () => {
  const expensive = (c: ReturnType<typeof setup>) => {
    c.store.updateSettings({ priceZone: "DK1", priceMaxEur: 100, priceMaxDelayMin: 60 });
    c.power.price = 250;
  };

  test("low-priority job held while price above threshold", async () => {
    const c = setup();
    expensive(c);
    c.power.cheapAt = c.now() + 30 * 60_000;
    c.setJobs([{ ...job(1), branch: "feature/x", event: "push", createdAt: c.now() }]);
    await c.w.tick();
    expect(c.dispatched).toEqual([]);
    const e = c.w.status().energy!;
    expect(e).toMatchObject({ zone: "DK1", maxEurPerMwh: 100, price: 250, error: null });
    expect(e.held).toEqual([{ jobId: 1, repo: "o/r", name: "j1", since: c.now(), reason: "power 250 €/MWh > 100 (DK1)", until: c.now() + 30 * 60_000 }]);
    expect(c.logs.recent().some((l) => l.line.includes("energy: holding o/r › j1"))).toBe(true);
    // price drops → released and dispatched
    c.power.price = 90;
    c.advance(30 * 60_000);
    await c.w.tick();
    expect(c.dispatched).toEqual(["o/r"]);
    expect(c.w.status().energy!.held).toEqual([]);
    expect(c.logs.recent().some((l) => l.line.includes("energy: releasing o/r › j1"))).toBe(true);
    // unknown price (API down) never holds; zone off → no energy status
    c.power.price = null;
    c.setJobs([{ ...job(2), branch: "feature/y" }]);
    await c.w.tick();
    expect(c.dispatched).toHaveLength(2);
    c.store.updateSettings({ priceZone: "" });
    expect(c.w.status().energy).toBeNull();
  });

  test("held job released at max delay", async () => {
    const c = setup();
    expensive(c);
    c.power.cheapAt = null; // not cheap within the known curve
    c.setJobs([{ ...job(1), event: "schedule", branch: "main" }]); // scheduled runs are deferrable even on main
    await c.w.tick();
    expect(c.w.status().energy!.held[0]).toMatchObject({ jobId: 1, until: c.now() + 60 * 60_000 });
    c.advance(59 * 60_000);
    await c.w.tick();
    expect(c.dispatched).toEqual([]);
    c.advance(60_000);
    await c.w.tick();
    expect(c.dispatched).toEqual(["o/r"]); // waited its maximum: runs even though power is still expensive
    // entries of jobs that vanished (cancelled) are dropped eventually
    c.setJobs([{ ...job(3), branch: "x" }]);
    await c.w.tick();
    c.setJobs([]);
    c.advance(3 * 3600_000);
    expect(c.w.status().energy!.held).toEqual([]);
  });

  test("high-priority job never held", async () => {
    const c = setup();
    expensive(c);
    c.setJobs([{ ...job(1), branch: "main", event: "push" }, { ...job(2), branch: "release/1.0", event: "workflow_dispatch" }]);
    await c.w.tick();
    expect(c.dispatched).toEqual(["o/r", "o/r"]);
    expect(c.w.status().energy!.held).toEqual([]);
    expect(deferrable(c.target, { ...job(9), branch: "main", event: "push" })).toBe(false);
    expect(deferrable(c.target, { ...job(9), branch: "main", event: "pull_request" })).toBe(true);
  });
});

describe("priority lanes (#19)", () => {
  test("branch globs and job priority", () => {
    expect(branchMatches("main", "main")).toBe(true);
    expect(branchMatches("main", "main2")).toBe(false);
    expect(branchMatches("release/*", "release/1.2")).toBe(true);
    expect(branchMatches("release/*", "release")).toBe(false);
    expect(branchMatches("v1.*", "v1x2")).toBe(false); // "." is literal
    expect(branchMatches("*", "feature/x")).toBe(true);
    const t = { priorityBranches: ["main", "release/*"] } as Target;
    expect(jobPriority(t, { ...job(1), branch: "main", event: "push" })).toBe(1);
    expect(jobPriority(t, { ...job(1), branch: "main" })).toBe(1); // webhook: event unknown
    expect(jobPriority(t, { ...job(1), branch: "main", event: "pull_request" })).toBe(0);
    expect(jobPriority(t, { ...job(1), branch: "main", event: "pull_request_target" })).toBe(0);
    expect(jobPriority(t, { ...job(1), branch: "feature" })).toBe(0);
    expect(jobPriority(t, job(1))).toBe(0);
  });

  test("dispatch order follows priority then age under saturation", async () => {
    const c = setup();
    const other = c.store.createTarget({ kind: "repo", name: "o/other", profileId: 1, credentialId: c.target.credentialId, maxConcurrency: 5, minWarm: 0, enabled: true, priorityBranches: [] });
    let slots = 3;
    (c.orch as any).dispatch = async (_t: Target, id: number) => (slots > 0 ? (slots--, c.jobIds.push(id), true) : false);
    c.setJobs([
      { ...job(1), branch: "feat", event: "pull_request", createdAt: 100 },
      { ...job(2), branch: "main", event: "push", createdAt: 300 },
      { ...job(3), branch: "feat", event: "push", createdAt: 50 },
      { ...job(4), branch: "release/2", event: "push", createdAt: 200 },
      { ...job(5), repo: other.name, branch: "main", event: "push", createdAt: 10 }, // other target has no priority branches
      { ...job(6), branch: "main", event: "pull_request", createdAt: 1 },
    ]);
    await c.w.tick();
    expect(c.jobIds).toEqual([4, 2, 6]); // priority jobs oldest first, then the oldest normal job
    // capacity frees: the next oldest normal jobs follow
    slots = 10;
    await c.w.tick();
    expect(c.jobIds.slice(3)).toEqual([5, 3, 1]);
  });

  test("a refused target stops taking jobs this round; other targets still get theirs", async () => {
    const c = setup();
    const other = c.store.createTarget({ kind: "repo", name: "o/other", profileId: 1, credentialId: c.target.credentialId, maxConcurrency: 5, minWarm: 0, enabled: true });
    const calls: [string, number][] = [];
    (c.orch as any).dispatch = async (t: Target, id: number) => (calls.push([t.name, id]), t.name === other.name);
    c.setJobs([{ ...job(1), branch: "main", createdAt: 1 }, { ...job(2), branch: "main", createdAt: 2 }, { ...job(3), repo: other.name, createdAt: 3 }]);
    await c.w.tick();
    expect(calls).toEqual([["o/r", 1], ["o/other", 3]]);
  });

  test("webhook jobs of lower priority wait behind a high-priority backlog", async () => {
    const c = setup();
    c.setAccept(false);
    c.setJobs([{ ...job(1), branch: "main", event: "push", createdAt: 1 }]);
    await c.w.tick();
    expect(c.jobIds).toEqual([1]);
    expect(c.w.jobQueued({ ...job(2), branch: "feature" })).toBeNull();
    expect(c.logs.recent().at(-1)!.line).toContain("waits behind higher-priority jobs");
    // a high-priority webhook job is still tried, and joins the backlog when refused
    await c.w.jobQueued({ ...job(3), branch: "main" });
    expect(c.jobIds).toEqual([1, 3]);
    // backlog dispatched → low-priority webhook jobs go straight through again
    c.setAccept(true);
    c.setJobs([{ ...job(1), branch: "main", event: "push", createdAt: 1 }, { ...job(3), branch: "main", createdAt: 2 }]);
    await c.w.tick();
    expect(c.w.jobQueued({ ...job(2), branch: "feature" })).not.toBeNull();
  });
});

describe("quotas (#36)", () => {
  test("jobs beyond daily quota are held and reported", async () => {
    const c = setup();
    const day = Date.UTC(2026, 11, 20);
    c.advance(day + 3_600_000 - 1_000_000); // 01:00 UTC
    c.store.updateTarget(c.target.id, { ...c.target, dailyMinutes: 10 });
    c.store.addJob({ target: "o/r", jobName: "x", profile: "universal", runner: "r", startedAt: 0, finishedAt: day + 60_000, durationSec: 9 * 60, status: "succeeded", exitCode: 0, log: "" });
    c.setJobs([job(1), job(2)]);
    await c.w.tick();
    expect(c.jobIds).toEqual([1, 2]); // 9 of 10 minutes used: still under
    c.store.addJob({ target: "o/r", jobName: "x", profile: "universal", runner: "r", startedAt: 0, finishedAt: day + 120_000, durationSec: 60, status: "succeeded", exitCode: 0, log: "" });
    c.setJobs([job(3), job(4)]);
    await c.w.tick();
    await c.w.tick();
    await c.w.jobQueued(job(5));
    expect(c.jobIds).toEqual([1, 2]);
    expect(c.alerts).toEqual(["Daily quota reached"]); // once per day
    expect(c.logs.recent().some((l) => l.line.includes("quota: o/r used 10 of its 10 runner-minutes"))).toBe(true);
    // yesterday's usage doesn't count tomorrow
    c.advance(24 * 3_600_000);
    await c.w.tick();
    expect(c.jobIds).toEqual([1, 2, 3, 4]);
  });
});

describe("Watcher", () => {
  test("dispatches each matching job once", async () => {
    const c = setup();
    c.setJobs([job(1), job(2), job(3, ["self-hosted-autoscale", "gpu"])]);
    await c.w.tick();
    expect(c.dispatched).toEqual(["o/r", "o/r"]);
    await c.w.tick();
    expect(c.dispatched).toHaveLength(2);
    expect(c.w.status().lastPollAt).toBe(1_000_000);
    expect(c.logs.recent()[0]!.line).toContain("dispatched o/r › j1");
    c.advance(11 * 60 * 1000); // dispatch memory expires
    await c.w.tick();
    await c.w.tick();
    expect(c.dispatched).toHaveLength(4);
  });

  test("a job whose runner died before starting it is re-dispatched, up to 3 times", async () => {
    const c = setup();
    c.setJobs([job(1)]);
    await c.w.tick();
    expect(c.jobIds).toEqual([1]);
    await c.w.tick();
    expect(c.dispatched).toHaveLength(1); // remembered
    c.lose(1);
    expect(c.logs.recent().at(-1)!.line).toContain("runner for job 1 exited before starting it; will retry");
    await c.w.tick();
    c.lose(1);
    await c.w.tick();
    expect(c.dispatched).toHaveLength(3);
    c.lose(1); // third loss: give up
    expect(c.logs.recent().at(-1)!.line).toContain("job 1 lost its runner 3 times; not retrying");
    await c.w.tick();
    expect(c.dispatched).toHaveLength(3);
    c.advance(11 * 60 * 1000); // memory + attempt count expire together
    await c.w.tick();
    await c.w.tick();
    expect(c.dispatched).toHaveLength(4);
  });

  test("re-dispatches a still-queued job whose runner ran a different job (#69)", async () => {
    const c = setup();
    c.setJobs([job(1)]);
    await c.w.tick();
    await c.w.tick();
    expect(c.jobIds).toEqual([1]); // deduped while its runner lives
    c.release(1); // that runner exited after running some other job; job 1 is still queued
    await c.w.tick();
    expect(c.jobIds).toEqual([1, 1]);
  });

  test("release does not count toward MAX_DISPATCH_ATTEMPTS (#69)", async () => {
    const c = setup();
    c.setJobs([job(1)]);
    for (let i = 0; i < 5; i++) {
      await c.w.tick();
      c.release(1);
    }
    c.lose(1);
    c.lose(1);
    expect(c.logs.recent().some((l) => l.line.includes("not retrying"))).toBe(false);
    await c.w.tick();
    expect(c.jobIds).toHaveLength(6);
  });

  test("a refused dispatch is not remembered, so the job is retried next poll", async () => {
    const c = setup();
    c.setJobs([job(1)]);
    c.setAccept(false);
    await c.w.tick();
    c.setAccept(true);
    await c.w.tick();
    expect(c.jobIds).toEqual([1, 1]);
  });  test("healthy webhooks relax polling to a 30s safety net; it reverts after an hour without deliveries", () => {
    const c = setup();
    expect(c.w.pollSeconds()).toBe(3);
    c.w.webhookReceived();
    expect(c.w.webhooksHealthy()).toBe(true);
    expect(c.w.pollSeconds()).toBe(30);
    c.store.updateSettings({ pollInterval: 60 });
    expect(c.w.pollSeconds()).toBe(60); // never faster than configured
    c.advance(61 * 60 * 1000);
    expect(c.w.webhooksHealthy()).toBe(false);
    expect(c.w.status()).toMatchObject({ pollSeconds: 60, webhook: { count: 1, healthy: false } });
  });  test("webhook fast path: dispatches the payload's job without listing; dedupes with polling; routes repo before org", async () => {
    const c = setup();
    c.store.createTarget({ kind: "org", name: "o", profileId: 1, credentialId: c.target.credentialId, maxConcurrency: 5, minWarm: 0, enabled: true });
    let listed = 0;
    const list = c.gh.listQueuedJobs;
    c.gh.listQueuedJobs = async (t) => (listed++, list(t, ""));
    await c.w.jobQueued(job(7));
    expect(listed).toBe(0);
    expect(c.dispatched).toEqual(["o/r"]); // repo target wins over org target
    expect(c.jobIds).toEqual([7]);
    expect(c.logs.recent().at(-1)!.line).toContain("dispatched o/r › j7");
    // the next poll sees the same job and does not dispatch it twice
    c.setJobs([job(7)]);
    await c.w.tick();
    expect(c.dispatched).toEqual(["o/r"]);
    // other repo in the org -> org target
    await c.w.jobQueued({ ...job(8), repo: "o/elsewhere" });
    expect(c.dispatched).toEqual(["o/r", "o"]);
    // unlabelled job matches no profile -> nothing
    await c.w.jobQueued({ ...job(9), labels: ["ubuntu-latest"] });
    expect(c.jobIds).toEqual([7, 8]);
  });

  test("webhook fast path: unknown repo, disabled target, draining → null; dispatch errors are recorded", async () => {
    const c = setup();
    expect(c.w.jobQueued({ ...job(1), repo: "x/y" })).toBeNull();
    expect(c.w.jobQueued({ ...job(1), repo: "o/disabled" })).toBeNull();
    // profile missing → null
    c.store.updateTarget(c.target.id, { ...c.target, profileId: 999 });
    expect(c.w.jobQueued(job(1))).toBeNull();
    c.store.updateTarget(c.target.id, c.target);
    (c.orch as any).draining = true;
    expect(c.w.jobQueued(job(1))).toBeNull();
    (c.orch as any).draining = false;
    (c.orch as any).dispatch = async () => {
      throw new GitHubAuthError("revoked");
    };
    await c.w.jobQueued(job(1));
    expect(c.w.status().targetErrors[c.target.id]).toBe("revoked");
    expect(c.alerts).toEqual(["GitHub credential expired or invalid"]);
  });  test("fork PR jobs: blocked by default (logged once), allowed, or routed to the fork profile (#12)", async () => {
    const c = setup();
    const calls: unknown[][] = [];
    (c.orch as any).dispatch = async (...a: unknown[]) => (calls.push(a), true);
    c.setJobs([{ ...job(1), fork: true }]);
    await c.w.tick();
    await c.w.tick();
    expect(calls).toEqual([]);
    expect(c.logs.recent().filter((l) => l.line.includes("blocked fork PR job o/r › j1 (fork policy: block)"))).toHaveLength(1);

    const iso = c.store.createProfile({ name: "iso", image: "", entrypoint: "", extraFlags: "", labels: [], autoCommitCache: false, minStandby: 0, maxJobMinutes: 10, isolated: true });
    c.store.updateTarget(c.target.id, { ...c.target, forkPolicy: "profile", forkProfileId: iso.id });
    c.setJobs([{ ...job(2), fork: true }]);
    await c.w.tick();
    expect(calls.at(-1)).toEqual([expect.objectContaining({ id: c.target.id }), 2, iso.id, undefined, ["self-hosted-autoscale"]]);

    c.store.updateTarget(c.target.id, { ...c.target, forkPolicy: "profile", forkProfileId: 999 }); // deleted profile → blocked
    c.setJobs([{ ...job(3), fork: true }]);
    await c.w.tick();
    expect(calls).toHaveLength(1);

    c.store.updateTarget(c.target.id, { ...c.target, forkPolicy: "allow" });
    c.setJobs([{ ...job(4), fork: true }, job(5)]);
    await c.w.tick();
    expect(calls.slice(1).map((x) => x[2])).toEqual([1, 1]);
  });

  test("webhook fast path looks up whether the run is a fork", async () => {
    const c = setup();
    const calls: unknown[][] = [];
    (c.orch as any).dispatch = async (...a: unknown[]) => (calls.push(a), true);
    const seen: number[] = [];
    c.gh.runIsFork = async (_t, _r, runId) => (seen.push(runId), true);
    await c.w.jobQueued(job(1));
    expect(seen).toEqual([1]);
    expect(calls).toEqual([]); // blocked
    // no token → not looked up (dispatch would fail anyway)
    const w = new Watcher({ store: c.store, gh: c.gh, orch: c.orch, logs: c.logs, alert: async () => {}, tokens: { get: async () => null } });
    await w.jobQueued(job(2));
    expect(seen).toEqual([1]);
  });  test("label aliases + unlabelled jobs are opt-in per target (#7)", async () => {
    const c = setup();
    c.setJobs([job(1, ["self-hosted", "linux"]), job(2, ["self-hosted-autoscale", "gpu"]), job(3, ["ubuntu-latest"])]);
    await c.w.tick();
    expect(c.jobIds).toEqual([]); // default: only self-hosted-autoscale jobs whose labels are all offered
    c.store.updateTarget(c.target.id, { ...c.target, acceptUnlabelled: true });
    c.advance(11 * 60 * 1000);
    await c.w.tick();
    expect(c.jobIds).toEqual([1]); // runs-on: [self-hosted, linux] now served
    c.store.updateTarget(c.target.id, { ...c.target, acceptUnlabelled: true, labelAliases: ["gpu", "ubuntu-latest"] });
    await c.w.tick();
    expect(c.jobIds).toEqual([1, 2, 3]);
    // webhook path applies the same rule before any API call
    let lookups = 0;
    c.gh.runIsFork = async () => (lookups++, false);
    c.store.updateTarget(c.target.id, { ...c.target });
    expect(c.w.jobQueued(job(4, ["ubuntu-latest"]))).toBeNull();
    expect(lookups).toBe(0);
  });

  test("wants(): case-insensitive autoscale label; aliases extend what the profile offers", () => {
    const c = setup();
    const p = c.store.universalProfile();
    const t = { ...c.target };
    expect(wants(t, p, ["Self-Hosted-Autoscale"])).toBe(true);
    expect(wants(t, p, ["self-hosted"])).toBe(false);
    expect(wants({ ...t, acceptUnlabelled: true }, p, ["self-hosted", "x64"])).toBe(true);
    expect(wants({ ...t, acceptUnlabelled: true }, p, ["windows"])).toBe(false);
    expect(wants({ ...t, labelAliases: ["gpu"] }, p, ["self-hosted-autoscale", "GPU"])).toBe(true);
  });  test("stops dispatching for a target once capacity is refused", async () => {
    const c = setup();
    c.setAccept(false);
    c.setJobs([job(1), job(2)]);
    await c.w.tick();
    expect(c.dispatched).toHaveLength(1);
    c.setAccept(true);
    await c.w.tick();
    expect(c.dispatched).toHaveLength(3);
  });

  test("skips while draining; concurrent ticks share work; filter", async () => {
    const c = setup();
    c.setJobs([job(1)]);
    (c.orch as any).draining = true;
    await c.w.tick();
    expect(c.dispatched).toEqual([]);
    (c.orch as any).draining = false;
    const a = c.w.tick();
    expect(c.w.tick()).toBe(a);
    await a;
    expect(c.dispatched).toHaveLength(1);
    c.setJobs([{ ...job(9) }]);
    await c.w.tick((t) => t.name === "nope");
    expect(c.dispatched).toHaveLength(1);
  });

  test("auth errors alert once per target; other errors recorded", async () => {
    const c = setup();
    c.setFail(new GitHubAuthError("bad token"));
    await c.w.tick();
    await c.w.tick();
    expect(c.alerts).toEqual(["GitHub credential expired or invalid"]);
    expect(c.w.status().targetErrors[c.target.id]).toBe("bad token");
    expect(c.w.status().lastError).toBe("o/r: bad token");
    c.setFail(new Error("boom"));
    await c.w.tick();
    expect(c.alerts).toHaveLength(1);
    c.setFail(null);
    await c.w.tick();
    expect(c.w.status().targetErrors).toEqual({});
    c.setFail(new GitHubAuthError("again"));
    await c.w.tick();
    expect(c.alerts).toHaveLength(2);
  });

  test("token resolution failures (e.g. revoked app installation) are recorded and alerted", async () => {
    const c = setup();
    const w = new Watcher({ store: c.store, gh: c.gh, orch: c.orch, logs: c.logs, alert: async (a) => c.alerts.push(a.title), tokens: { get: async () => { throw new GitHubAuthError("installation revoked"); } } });
    await w.pollTarget(c.target);
    expect(w.status().targetErrors[c.target.id]).toBe("installation revoked");
    expect(c.alerts).toEqual(["GitHub credential expired or invalid"]);
    expect(c.dispatched).toEqual([]);
  });

  test("missing credential or profile is reported", async () => {
    const c = setup();
    await c.w.pollTarget({ ...c.target, credentialId: 999 });
    expect(c.w.status().targetErrors[c.target.id]).toBe("missing credential or profile");
    await c.w.pollTarget({ ...c.target, profileId: 999 });
    expect(c.w.status().targetErrors[c.target.id]).toBe("missing credential or profile");
  });

  test("start/stop loop", async () => {
    const c = setup();
    c.store.updateSettings({ pollInterval: 1 });
    let ticks = 0;
    const orig = c.w.tick.bind(c.w);
    c.w.tick = (f) => {
      ticks++;
      return orig(f);
    };
    (c.gh as any).rate = { remaining: null, limit: null, resetAt: null };
    c.w.start();
    c.w.start();
    expect(c.w.status().running).toBe(true);
    await until(() => ticks >= 1);
    c.w.stop();
    c.w.stop();
    expect(c.w.status().running).toBe(false);
  });

  test("loop reschedules while running", async () => {
    const c = setup();
    let ticks = 0;
    c.w.tick = async () => {
      ticks++;
    };
    const orig = (await import("../src/watcher.ts")).nextDelay;
    expect(orig).toBeDefined();
    c.store.setRaw("pollInterval", "0.001");
    c.w.start();
    await until(() => ticks >= 3);
    c.w.stop();
  });

  test("default clock", async () => {
    const c = setup();
    const w = new Watcher({ store: c.store, gh: c.gh, orch: c.orch, logs: c.logs, alert: async () => {}, tokens: patTokens(c.store) });
    await w.tick();
    expect(w.status().lastPollAt).toBeGreaterThan(1_000_000_000_000);
  });
});
