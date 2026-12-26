import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { decrypt, deriveKey } from "../src/crypto.ts";
import { JOB_HISTORY_LIMIT, SESSION_TTL_MS, Store } from "../src/db.ts";
import { pat, tempDir, testStore } from "./helpers.ts";

const profileInput = { name: "php", image: "img", entrypoint: "echo hi", extraFlags: "--memory 1g", labels: ["php"], autoCommitCache: false, minStandby: 1, maxJobMinutes: 30 };

describe("Store", () => {
  test("seeds universal profile once (file db)", () => {
    const path = join(tempDir(), "x.sqlite");
    const s = testStore(Date.now, path);
    const u = s.universalProfile();
    expect(u).toMatchObject({ name: "universal", image: "", isUniversal: true, minStandby: 1, maxJobMinutes: 60, autoCommitCache: true, labels: [] });
    s.close();
    const s2 = testStore(Date.now, path);
    expect(s2.listProfiles()).toHaveLength(1);
    s2.close();
  });

  test("settings defaults, update, validation", () => {
    const s = testStore();
    expect(s.getSettings()).toEqual({ globalMaxRunners: 4, pollInterval: 3, cacheTtlDays: 7, discordWebhook: "", ntfyUrl: "", webhookSecret: "", autoAddNewRepos: false, maintenanceWindows: "", maintenanceLeadMinutes: 30, hostedPricePerMinute: "0.008", prepullAt: "", publicBadge: false, localCacheUrl: "", localCacheMaxGb: 10, githubRoleMap: "", alertRoutes: "", alertQuietHours: "", proxmoxUrl: "", proxmoxTokenId: "", proxmoxSecret: "", proxmoxNode: "", proxmoxTemplate: 0, proxmoxMaxVms: 0, proxmoxIdleMinutes: 10, proxmoxJoinUrl: "", sizedLabels: false, slackWebhook: "", queueWaitSlo: "", diskLowPct: 15, diskHighPct: 25, diskCriticalPct: 5, diskPruneBuildCache: false, egressAlertNew: false, scanAlertNew: false, rateAlertPct: 10 });
    expect(s.updateSettings({ globalMaxRunners: 8.7, ntfyUrl: "https://n", cacheTtlDays: 0, bogus: 1, pollInterval: undefined } as any)).toMatchObject({
      globalMaxRunners: 8, ntfyUrl: "https://n", cacheTtlDays: 0, pollInterval: 3,
    });
    expect(() => s.updateSettings({ globalMaxRunners: 0 })).toThrow("invalid globalMaxRunners");
    expect(() => s.updateSettings({ cacheTtlDays: -1 })).toThrow("invalid cacheTtlDays");
    expect(() => s.updateSettings({ pollInterval: NaN })).toThrow();
    expect(s.getRaw("missing")).toBeNull();
  });

  test("password + sessions", async () => {
    let now = 1000;
    const s = testStore(() => now);
    expect(s.hasPassword()).toBe(false);
    expect(await s.checkPassword("whatever")).toBe(false);
    await expect(s.setPassword("short")).rejects.toThrow("at least 8");
    await s.setPassword("correct horse");
    expect(s.hasPassword()).toBe(true);
    expect(s.getRaw("adminPasswordHash")).not.toContain("correct");
    expect(await s.checkPassword("correct horse")).toBe(true);
    expect(await s.checkPassword("nope")).toBe(false);
    const tok = s.createSession();
    expect(s.validSession(tok)).toBe(true);
    expect(s.validSession(undefined)).toBe(false);
    expect(s.validSession("bad")).toBe(false);
    s.deleteSession(tok);
    expect(s.validSession(tok)).toBe(false);
    const tok2 = s.createSession();
    now += SESSION_TTL_MS + 1;
    expect(s.validSession(tok2)).toBe(false);
  });

  test("profiles CRUD", () => {
    const s = testStore();
    const p = s.createProfile(profileInput);
    expect(p).toMatchObject({ ...profileInput, isUniversal: false });
    expect(s.getProfile(p.id)).toEqual(p);
    expect(s.getProfile(999)).toBeNull();
    expect(s.updateProfile(p.id, { ...profileInput, autoCommitCache: true, name: "php2" })).toMatchObject({ name: "php2", autoCommitCache: true });
    expect(s.updateProfile(999, profileInput)).toBeNull();
    expect(s.listProfiles().map((x) => x.name)).toEqual(["universal", "php2"]);
    expect(() => s.deleteProfile(s.universalProfile().id)).toThrow("cannot be deleted");
    expect(() => s.deleteProfile(999)).toThrow("not found");
    const c = s.createCredential("c", "tok");
    s.createTarget({ kind: "repo", name: "o/r", profileId: p.id, credentialId: c.id, maxConcurrency: 1, minWarm: 0, enabled: true });
    expect(() => s.deleteProfile(p.id)).toThrow("in use");
    s.deleteTarget(s.listTargets()[0]!.id);
    s.deleteProfile(p.id);
    expect(s.getProfile(p.id)).toBeNull();
  });

  test("credentials encrypted at rest", () => {
    const s = testStore();
    expect(() => s.createCredential("", "x")).toThrow("required");
    const c = s.createCredential("main", "ghp_secret");
    expect(c.name).toBe("main");
    const raw = s.db.query("SELECT token_enc FROM credentials").get() as { token_enc: string };
    expect(raw.token_enc).not.toContain("ghp_secret");
    expect(decrypt(deriveKey("test"), raw.token_enc)).toBe("ghp_secret");
    expect(pat(s, c.id)).toBe("ghp_secret");
    expect(pat(s, null)).toBeNull();
    expect(pat(s, 999)).toBeNull();
    s.updateCredentialToken(c.id, "ghp_new");
    expect(pat(s, c.id)).toBe("ghp_new");
    expect(JSON.stringify(s.listCredentials())).not.toContain("ghp");
    const t = s.createTarget({ kind: "org", name: "acme", profileId: 1, credentialId: c.id, maxConcurrency: 2, minWarm: 1, enabled: false });
    expect(() => s.deleteCredential(c.id)).toThrow("in use");
    s.deleteTarget(t.id);
    s.deleteCredential(c.id);
    expect(s.listCredentials()).toEqual([]);
  });

  test("usage per UTC day, target and profile survives the job-history cap (#36, #43)", () => {
    const s = testStore();
    const d1 = Date.UTC(2026, 11, 19, 23, 59);
    const d2 = Date.UTC(2026, 11, 20, 0, 1);
    s.addJob({ target: "o/r", jobName: "x", profile: "universal", runner: "r", startedAt: 0, finishedAt: d1, durationSec: 60, status: "succeeded", exitCode: 0, log: "" });
    s.addJob({ target: "o/r", jobName: "x", profile: "universal", runner: "r", startedAt: 0, finishedAt: d2, durationSec: 30, status: "succeeded", exitCode: 0, log: "" });
    s.addJob({ target: "o/r", jobName: "x", profile: "gpu", runner: "r", startedAt: 0, finishedAt: d2, durationSec: 45, status: "succeeded", exitCode: 0, log: "" });
    s.addJob({ target: "o/r", jobName: "x", profile: "universal", runner: "r", startedAt: 0, finishedAt: d2, durationSec: 15, status: "succeeded", exitCode: 0, log: "" });
    expect(s.usageSeconds("o/r", d1)).toBe(60);
    expect(s.usageSeconds("o/r", d2)).toBe(90);
    expect(s.usageSeconds("other", d2)).toBe(0);
    expect(s.listUsage(d2)).toEqual([
      { day: "2026-12-20", target: "o/r", profile: "gpu", jobs: 1, seconds: 45 },
      { day: "2026-12-20", target: "o/r", profile: "universal", jobs: 2, seconds: 45 },
    ]);
    expect(s.listUsage(d1)).toHaveLength(3);
    s.db.exec("DELETE FROM jobs");
    expect(s.usageSeconds("o/r", d2)).toBe(90);
  });

  test("targets CRUD", () => {
    const s = testStore();
    const t = s.createTarget({ kind: "org", name: "acme", profileId: 1, credentialId: null, maxConcurrency: 2, minWarm: 1, enabled: false });
    expect(t).toEqual({ id: t.id, kind: "org", name: "acme", profileId: 1, credentialId: null, maxConcurrency: 2, minWarm: 1, enabled: false, disabledReason: null, forkPolicy: "block", forkProfileId: null, labelAliases: [], acceptUnlabelled: false, priorityBranches: ["main", "master", "release/*"], dailyMinutes: 0, preferNodes: [], avoidNodes: [] });
    expect(s.getTarget(t.id)).toEqual(t);
    expect(s.getTarget(999)).toBeNull();
    expect(s.updateTarget(t.id, { ...t, enabled: true })!.enabled).toBe(true);
    expect(s.updateTarget(999, t)).toBeNull();
  });

  test("jobs history is capped", () => {
    const s = testStore();
    const base = { target: "o/r", jobName: "build", profile: "universal", runner: "ghaar-1", startedAt: 1, finishedAt: 2, durationSec: 1, status: "succeeded" as const, exitCode: 0, log: "l" };
    for (let i = 0; i < JOB_HISTORY_LIMIT + 3; i++) s.addJob({ ...base, jobName: `j${i}` });
    expect(s.listJobs(1000)).toHaveLength(JOB_HISTORY_LIMIT);
    const [latest] = s.listJobs();
    expect(latest!.jobName).toBe(`j${JOB_HISTORY_LIMIT + 2}`);
    expect("log" in latest!).toBe(false);
    expect(s.listJobs()).toHaveLength(100);
    expect(s.getJob(latest!.id)!.log).toBe("l");
    expect(s.getJob(1)).toBeNull();
  });

  test("default clock", () => {
    const s = new Store(":memory:", deriveKey("k"), { globalMaxRunners: 1, pollInterval: 1, cacheTtlDays: 1, discordWebhook: "", ntfyUrl: "", webhookSecret: "", minStandbyRunners: 0, maxJobMinutes: 1 });
    expect(s.validSession(s.createSession())).toBe(true);
  });

  test("synchronous = NORMAL: no fsync per commit (UI stalled under disk load)", () => {
    const s = new Store(":memory:", deriveKey("k"), { globalMaxRunners: 1, pollInterval: 1, cacheTtlDays: 1, discordWebhook: "", ntfyUrl: "", webhookSecret: "", minStandbyRunners: 0, maxJobMinutes: 1 });
    expect((s.db.query("PRAGMA synchronous").get() as { synchronous: number }).synchronous).toBe(1);
  });
});

describe("upgrade safety (#10)", () => {
  test("migrating an existing database writes a consistent backup first; fresh and current databases don't", () => {
    const dir = tempDir();
    const path = join(dir, "ghaar.sqlite");
    const old = new Database(path, { create: true });
    old.exec("CREATE TABLE profiles (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, image TEXT NOT NULL DEFAULT '', entrypoint TEXT NOT NULL DEFAULT '', extra_flags TEXT NOT NULL DEFAULT '', labels TEXT NOT NULL DEFAULT '[]', auto_commit_cache INTEGER NOT NULL DEFAULT 1, min_standby INTEGER NOT NULL DEFAULT 0, max_job_minutes INTEGER NOT NULL DEFAULT 60, is_universal INTEGER NOT NULL DEFAULT 0)");
    old.exec("INSERT INTO profiles (name, is_universal) VALUES ('legacy', 1)");
    old.close();
    const s = testStore(() => 1234, path);
    expect(s.backupPath).toBe(`${path}.bak-1234`);
    const bak = new Database(s.backupPath!);
    expect((bak.query("SELECT name FROM profiles").get() as { name: string }).name).toBe("legacy");
    expect((bak.query("PRAGMA table_info(profiles)").all() as { name: string }[]).some((c) => c.name === "limits")).toBe(false); // pre-migration copy
    bak.close();
    expect(s.listProfiles()[0]).toMatchObject({ name: "legacy", limits: {}, isolated: false });
    s.close();
    expect(testStore(() => 5678, path).backupPath).toBeNull(); // already current
    expect(testStore(() => 1, join(dir, "fresh.sqlite")).backupPath).toBeNull(); // fresh install
    expect(Store.schemaVersion).toBeGreaterThanOrEqual(8);
  });
});
