import { describe, expect, test } from "bun:test";
import { GitHub, GitHubAuthError } from "../src/github.ts";
import { LogBus } from "../src/logs.ts";
import type { Orchestrator } from "../src/orchestrator.ts";
import type { QueuedJob, Target } from "../src/types.ts";
import { nextDelay, wants, Watcher } from "../src/watcher.ts";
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
  } as unknown as Orchestrator;
  const alerts: string[] = [];
  const logs = new LogBus();
  const w = new Watcher({ store, gh, orch, logs, alert: async (a) => alerts.push(a.title), tokens: patTokens(store), now: () => now });
  return {
    store, gh, orch, w, logs, alerts, dispatched, target, jobIds,
    lose: (id: number) => lostHandlers.forEach((f) => f(id)),
    setJobs: (j: QueuedJob[]) => (jobs = j),
    setFail: (e: Error | null) => (fail = e),
    setAccept: (a: boolean) => (accept = a),
    advance: (ms: number) => (now += ms),
  };
}

const job = (id: number, labels = ["self-hosted-autoscale"]): QueuedJob => ({ id, runId: 1, name: `j${id}`, repo: "o/r", labels });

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
    expect(calls.at(-1)).toEqual([expect.objectContaining({ id: c.target.id }), 2, iso.id]);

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
