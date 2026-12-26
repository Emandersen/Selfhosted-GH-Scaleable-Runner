import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import {
  App,
  ago,
  autoStart,
  formData,
  renderAuth,
  renderCache,
  renderDashboard,
  renderJobs,
  renderUsage,
  renderFlaky,
  renderSlowSteps,
  renderConfigIO,
  renderTokens,
  renderNodes,
  capBar,
  standbyText,
  renderActionsCache,
  renderEgress,
  cleanupTag,
  scanTag,
  renderScan,
  renderScanFor,
  quotaText,
  gpuText,
  loginError,
  renderDebug,
  renderLogLines,
  renderGitHubApp,
  renderWebhook,
  renderPicker,
  renderVerify,
  renderSetup,
  renderDoctor,
  renderAudit,
  setupIncomplete,
  renderMeta,
  parseHash,
  renderProfiles,
  limitsText,
  renderSettings,
  renderAlertLog,
  renderRecommendations,
  phasesLine,
  phaseSummary,
  resourcesLine,
  renderRuns,
  renderRun,
  renderRunLog,
  settingGroup,
  renderShell,
  renderTargets,
  type AppDeps,
} from "../ui/app.ts";

const win = new Window({ url: "http://localhost/" });
const doc = win.document as unknown as Document;
const g = globalThis as any;
let prevDoc: unknown;
beforeAll(() => {
  prevDoc = g.document;
  g.document = doc;
});
afterAll(() => {
  g.document = prevDoc;
  void win.happyDOM.close();
});

const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async () => {
  for (let i = 0; i < 10; i++) await tick();
};

const NOW = 1_700_000_000_000;
const status = (over: any = {}) => ({
  capacity: { active: 1, standby: 1, max: 4 },
  draining: false,
  lastError: "",
  watcher: { running: true, lastPollAt: NOW - 5000, lastError: "", rate: { remaining: null, limit: null } },
  runners: [],
  ...over,
});
const profiles = [
  { id: 1, name: "universal", isUniversal: true, image: "", labels: [], minStandby: 1, maxJobMinutes: 60, autoCommitCache: true },
  { id: 2, name: "gpu", isUniversal: false, image: "img/gpu", labels: ["gpu"], minStandby: 0, maxJobMinutes: 30, autoCommitCache: false },
];
const targets = [
  { id: 1, name: "o/r", kind: "repo", profileId: 1, credentialId: 1, maxConcurrency: 2, minWarm: 0, enabled: true, active: 1, error: "bad token" },
  { id: 2, name: "org", kind: "org", profileId: 9, credentialId: null, maxConcurrency: 3, minWarm: 1, enabled: false },
];
const creds = [{ id: 1, name: "main" }];
const jobs = [
  { id: 7, target: "o/r", jobName: "build", profile: "universal", durationSec: 65, status: "succeeded", finishedAt: NOW },
  { id: 8, target: "o/r", jobName: "x", profile: "universal", durationSec: 1, status: "weird", finishedAt: NOW },
];
const cache = {
  ttlDays: 7,
  images: [
    { ref: "ghaar-cache/universal:latest", size: "1GB", createdAt: NOW - 1000, expiresAt: NOW + 3600_000 },
    { ref: "ghaar-cache/old:latest", size: "2GB", createdAt: NOW - 1000, expiresAt: NOW - 1 },
  ],
  disk: { toolcache: 2048, pkg: 0 },
};
const settings = [
  { key: "globalMaxRunners", env: "GLOBAL_MAX_RUNNERS", type: "int", min: 1, editable: true, value: 4, source: "default", hint: "cap" },
  { key: "pollInterval", env: "POLL_INTERVAL", type: "int", min: 1, editable: true, value: 3, source: "env" },
  { key: "webhookSecret", env: "WEBHOOK_SECRET", type: "secret", editable: true, value: "s", source: "ui" },
  { key: "ntfyUrl", env: "NTFY_URL", type: "string", editable: true, value: "", source: "default", placeholder: "https://ntfy.sh/x" },
  { key: "autoAddNewRepos", env: "AUTO_ADD_NEW_REPOS", type: "bool", editable: true, value: false, source: "default" },
  { key: "hostDataDir", env: "HOST_DATA_DIR", type: "string", editable: false, value: "/srv/data", source: "detected", hint: "detected" },
  { key: "secretKey", env: "SECRET_KEY", type: "secret", editable: false, value: "", source: "default" },
];

describe("pure helpers", () => {
  test("ago", () => {
    expect(ago(null, NOW)).toBe("never");
    expect(ago(NOW - 65_000, NOW)).toContain("ago");
    expect(ago(NOW + 5000, NOW)).toContain("ago");
  });

  test("renderLogLines hides banner and filters", () => {
    const lines = [
      { seq: 1, ts: NOW, runner: "ghaar-a", line: "banner junk" },
      { seq: 2, ts: NOW, runner: "ghaar-a", line: "Listening for Jobs" },
      { seq: 3, ts: NOW, runner: "ghaar-b", line: "Listening for Jobs" },
      { seq: 4, ts: NOW, runner: "ghaar-b", line: "✖ failed <x>" },
    ];
    const all = renderLogLines(lines, null);
    expect(all).not.toContain("banner junk");
    expect(all).toContain("&lt;x&gt;");
    expect(all).toContain("log-fail");
    expect(renderLogLines(lines, "ghaar-a")).not.toContain("failed");
    expect(renderLogLines([], null)).toContain("no log output");
  });

  test("renderAuth / renderShell / renderMeta", () => {
    expect(renderAuth(true)).toContain('data-form="setup"');
    const login = renderAuth(false, "nope <b>");
    expect(login).toContain('data-form="login"');
    expect(login).toContain("nope &lt;b&gt;");
    expect(renderShell("jobs", "BODY", "")).not.toContain("data-flash");
    const sh = renderShell("jobs", "BODY", "hi", "META");
    expect(sh).toContain("data-flash");
    expect(sh).toContain("META");
    expect(sh).toContain('class="tab on">history');
    expect(renderMeta(status())).toContain("polling");
    expect(renderMeta(status())).toContain('title="rate limit not known yet">api <span class="hi">0 req/h</span>');
    const low = renderMeta(status({ draining: true, watcher: { running: true, rate: { remaining: 10, limit: 5000 } } }));
    expect(low).toContain("draining");
    expect(low).toContain('class="warn">0 req/h');
    expect(renderMeta(status({ watcher: { running: false, rate: { remaining: 4000, limit: 5000 } } }))).toContain("paused");
    const ok = renderMeta(status({ watcher: { running: true, rate: { remaining: 4000, limit: 5000 }, api: { requests: 50, notModified: 0, lastHour: 42 } } }));
    expect(ok).toContain('title="4000/5000 requests left this hour"');
    expect(ok).toContain('class="hi">42 req/h');
    expect(renderMeta(status({ watcher: { running: true, rate: { remaining: 4000, limit: 5000 }, api: { requests: 10, notModified: 9 } } }))).toContain("90% free");
    expect(renderMeta(status({ watcher: { running: true, rate: { remaining: 4000, limit: 5000 }, api: { requests: 0, notModified: 0 } } }))).not.toContain("free");
  });

  test("renderDashboard variants", () => {
    const a = renderDashboard(status(), [], null, NOW);
    expect(a).toContain(">drain<");
    expect(a).toContain("no runners");
    expect(a).toContain('class="tab on">all runners');
    const b = renderDashboard(
      status({
        draining: true,
        lastError: "boom",
        watcher: { running: true, lastPollAt: null, lastError: "rate", rate: { remaining: 10, limit: 5000 } },
        runners: [
          { name: "ghaar-a", kind: "active", profile: "universal", target: "o/r", jobName: "build", assignedAt: NOW - 1000, startedAt: NOW - 9000 },
          { name: "ghaar-b", kind: "standby", profile: "universal", target: null, jobName: null, assignedAt: null, startedAt: NOW - 9000 },
        ],
      }),
      [],
      "ghaar-a",
      NOW,
    );
    expect(b).toContain(">resume<");
    expect(b).toContain("watcher: rate");
    expect(b).toContain("boom");
    expect(b).toContain("log · ghaar-a");
    expect(b).toContain('class="click sel"');
    expect(b).toContain("last poll never");
    expect(b).not.toContain("data-versions");
    expect(b).not.toContain("data-queue-wait");
    expect(b).not.toContain("data-maintenance");
    const mw = { start: Date.UTC(2026, 11, 20, 3), end: Date.UTC(2026, 11, 20, 5) };
    expect(renderDashboard(status({ maintenance: { ...mw, phase: "upcoming", autoDrained: true } }), [], null, NOW)).toContain("maintenance window starting soon: 2026-12-20 03:00 – 05:00 UTC · drained automatically");
    expect(renderDashboard(status({ draining: false, maintenance: { ...mw, phase: "active", autoDrained: false } }), [], null, NOW)).toContain("in progress: 2026-12-20 03:00 – 05:00 UTC · resumed by hand");
    expect(renderDashboard(status({ draining: true, maintenance: { ...mw, phase: "active", autoDrained: false } }), [], null, NOW)).toContain("05:00 UTC</div>");
    expect(renderDashboard(status({ queueWait: { p50: 3, p95: 65, n: 12 } }), [], null, NOW)).toContain("queue wait p50 3s · p95 1m 5s");
    expect(renderDashboard(status({ versions: { ghaar: "0.1.0", runner: null, schema: 8 } }), [], null, NOW)).toContain("ghaar 0.1.0 · runner ? · schema 8");
  });

  test("why jobs wait, node capacity bars, placement fields (#16)", () => {
    const w = renderDashboard(status({ waiting: [{ jobId: 7, target: "o/<b>r", reason: "no node has gpu", at: NOW }] }), [], null, NOW);
    expect(w).toContain("data-waiting");
    expect(w).toContain("waiting: o/&lt;b&gt;r job 7 · no node has gpu");
    expect(renderDashboard(status({ waiting: [] }), [], null, NOW)).not.toContain("data-waiting");
    expect(capBar(1, 4)).toBe('<span class="meter mini"><i class="a" style="width:25%"></i></span> 1/4');
    expect(capBar(3, 0)).toContain("width:100%");
    const p = renderProfiles([{ id: 2, name: "cuda", labels: [], nodeLabels: ["gpu", "cuda"], limits: {} }], { id: 2, name: "cuda", labels: [], nodeLabels: ["gpu"], limits: {} });
    expect(p).toContain('name="nodeLabels" value="gpu"');
    expect(p).toContain("on gpu + cuda");
  });

  test("node standby and cold start (#17)", () => {
    expect(standbyText({})).toContain("on demand");
    expect(standbyText(undefined)).toContain("on demand");
    expect(standbyText({ universal: 1, "<x>": 2 })).toBe("universal 1 · &lt;x&gt; 2");
    const base = { id: 3, name: "box", labels: [], maxRunners: 2, runners: 0, online: true, enabled: true, inventory: null, version: null, lastSeenAt: null };
    const data = { local: { max: 4, labels: ["x64"], runners: 0, coldStartSec: 7 }, nodes: [{ ...base, standby: { universal: 1 }, coldStartSec: 12 }, { ...base, id: 4, name: "cold", standby: {}, coldStartSec: null }] };
    const html = renderNodes(data, null, null, NOW);
    expect(html).toContain("cold start 7s");
    expect(html).toContain('data-cold-start="box">12s');
    expect(html).toContain('data-node-standby="box">universal 1');
    expect(html).toContain('data-node-standby="cold"><span class="dim">on demand');
    expect(renderNodes({ ...data, local: { ...data.local, coldStartSec: null } }, null, null, NOW)).not.toContain("cold start 7s");
    // the standby field only appears when editing an existing node, pre-filled
    expect(renderNodes(data, null, null, NOW)).not.toContain('name="standby"');
    expect(renderNodes(data, { ...base, standby: { universal: 1, cuda: 2 } }, null, NOW)).toContain('name="standby" value="universal=1, cuda=2"');
    expect(renderNodes(data, { ...base }, null, NOW)).toContain('name="standby" value=""');
  });

  test("renderProfiles new and editing", () => {
    const n = renderProfiles(profiles, null);
    expect(n).toContain("new specialized profile");
    expect(n).toContain("(default)");
    expect(n).toContain('data-action="profile-delete" data-id="2"');
    expect(n).not.toContain('data-action="profile-delete" data-id="1"');
    const e = renderProfiles(profiles, profiles[0]);
    expect(e).toContain("edit profile: universal");
    expect(e).toContain("readonly");
    expect(e).toContain("profile-cancel");
    expect(renderProfiles(profiles, profiles[1])).not.toContain("checked>");
    expect(limitsText()).toContain("unlimited");
    expect(limitsText({ cpus: "2", memory: "8g", pidsLimit: 100, gpus: "all", shmSize: "1g" })).toBe("2 cpu · 8g mem · 100 pids · gpu all · 1g shm");
    const lim = renderProfiles([{ ...profiles[1], limits: { cpus: "2" } }], { ...profiles[1], limits: { cpus: "2", memory: "4g", pidsLimit: 50, gpus: "1", shmSize: "256m" } });
    expect(lim).toContain(">2 cpu<");
    for (const v of ['name="cpus" value="2"', 'name="memory" value="4g"', 'name="pidsLimit" type="number" min="1" value="50"', 'name="gpus" value="1"', 'name="shmSize" value="256m"']) expect(lim).toContain(v);
  });

  test("renderGitHubApp: loading, connect form, connected", () => {
    expect(renderGitHubApp(null)).toContain("loading");
    const form = renderGitHubApp({ configured: false, suggestedBaseUrl: "http://h:8080" });
    expect(form).toContain('data-form="github-app"');
    expect(form).toContain('value="http://h:8080"');
    const on = renderGitHubApp({
      configured: true,
      slug: "ghaar-x",
      htmlUrl: "https://gh/apps/ghaar-x",
      installUrl: "https://gh/apps/ghaar-x/installations/new",
      error: "boom",
      installations: [
        { id: 1, account: "acme", type: "Organization", selection: "all" },
        { id: 2, account: "me", type: "User", selection: "selected" },
      ],
    });
    expect(on).toContain('href="https://gh/apps/ghaar-x/installations/new"');
    expect(on).toContain("all repos");
    expect(on).toContain("selected repos");
    expect(on).toContain(">org<");
    expect(on).toContain(">user<");
    expect(on).toContain("boom");
    expect(renderGitHubApp({ configured: true, slug: "s", htmlUrl: "", installUrl: "", error: null, installations: [] })).toContain("not installed anywhere yet");
  });

  test("renderWebhook: healthy/unhealthy, unsubscribed warning, deliveries", () => {
    const base = { configured: true, slug: "s", htmlUrl: "", installUrl: "", settingsUrl: "https://gh/settings/apps/s/permissions", error: null, installations: [] };
    expect(renderWebhook({ ...base, webhook: null }, NOW)).toBe("");
    const off = renderWebhook({ ...base, webhook: { enabled: false, url: "http://localhost:8080/api/webhooks/github", subscribed: false, deliveries: [], lastAt: null, count: 0, healthy: false, pollSeconds: 3 } }, NOW);
    expect(off).toContain("not receiving");
    expect(off).toContain("polling every 3s instead");
    expect(off).toContain('href="https://gh/settings/apps/s/permissions"');
    expect(off).toContain('name="publicUrl" required value="http://localhost:8080"');
    expect(off).toContain("no deliveries yet");
    expect(off).toContain('created without a webhook. <a href="https://gh/settings/apps/s"');
    expect(renderWebhook({ ...base, webhook: { error: "boom" } }, NOW)).toContain("couldn't read webhook status: boom");
    const on = renderWebhook({
      ...base,
      webhook: {
        enabled: true, url: "https://x.io/api/webhooks/github", subscribed: true, lastAt: NOW - 60_000, count: 4, healthy: true, pollSeconds: 30,
        deliveries: [{ id: 1, event: "workflow_job.queued", status: 200, at: NOW - 60_000 }, { id: 2, event: "ping", status: 0, at: NOW - 120_000 }, { id: 3, event: "ping", status: 502, at: NOW }],
      },
    }, NOW);
    expect(on).toContain("receiving");
    expect(on).toContain("polling relaxed to every 30s");
    expect(on).not.toContain("isn't subscribed");
    expect(on).not.toContain("created without a webhook");
    expect(on).toContain('class="ok">200');
    expect(on).toContain('class="err">no response');
    expect(on).toContain('class="err">502');
    expect(renderGitHubApp({ ...base, webhook: { url: "u", subscribed: true, deliveries: [], lastAt: null, count: 0, healthy: false, pollSeconds: 3 } })).toContain("webhooks");
  });

  test("renderTargets variants", () => {
    const empty = renderTargets([], profiles, [], null, "");
    expect(empty).toContain("no targets yet");
    expect(empty).toContain("loading github app");
    expect(empty).toContain(">none<");
    const full = renderTargets([{ ...targets[0], disabledReason: "GitHub App access revoked on GitHub" }, targets[1]], profiles, [...creds, { id: 5, name: "GitHub App · acme", kind: "app" }], targets[1], "✔ ok");
    expect(full).toContain('<div class="warn">GitHub App access revoked on GitHub</div>');
    expect(full).toContain("bad token");
    expect(full).toContain(">?<");
    expect(full).toContain(">main<");
    expect(full).toContain(">enable<");
    expect(full).toContain("edit target: org");
    expect(full).toContain('data-test-result class="ok"');
    expect(full).toContain("target-cancel");
    expect(full).toContain(">github app<");
    const fp = renderTargets([{ ...targets[0], forkPolicy: "allow" }], [...profiles, { ...profiles[1], id: 7, name: "iso", isolated: true }], creds, { ...targets[0], forkPolicy: "profile", forkProfileId: 7 }, "");
    expect(fp).toContain("forks: allow");
    const la = renderTargets([{ ...targets[0], acceptUnlabelled: true, labelAliases: ["gpu"] }], profiles, creds, { ...targets[0], labelAliases: "a, b", acceptUnlabelled: true }, "");
    expect(la).toContain("any labels");
    expect(la).toContain("+gpu");
    expect(la).toContain('name="labelAliases" value="a, b"');
    expect(la).toContain('name="acceptUnlabelled" checked');
    expect(renderTargets([], profiles, [], { priorityBranches: ["main", "hotfix/*"] }, "")).toContain('name="priorityBranches" value="main, hotfix/*"');
    expect(renderTargets([], profiles, [], {}, "")).toContain('name="priorityBranches" value="main, master, release/*"');
    expect(la).toContain('name="priorityBranches" value="main, master, release/*"');
    expect(la).not.toContain(" min</span>");
    expect(renderTargets([{ ...targets[0], dailyMinutes: 60, usedMinutesToday: 12 }], profiles, creds, null, "")).toContain(">12/60 min</span>");
    expect(renderTargets([{ ...targets[0], dailyMinutes: 60, usedMinutesToday: 60 }], profiles, creds, null, "")).toContain("60/60 min · over quota");
    expect(renderTargets([{ ...targets[0], dailyMinutes: 60 }], profiles, creds, { dailyMinutes: 60 }, "")).toContain(">0/60 min");
    expect(renderTargets([], profiles, [], { dailyMinutes: 60 }, "")).toContain('name="dailyMinutes" type="number" min="0" value="60"');
    expect(renderTargets([], profiles, [], { labelAliases: ["x", "y"] }, "")).toContain('value="x, y"');
    expect(fp).toContain('<option value="profile" selected>');
    expect(fp).toContain('<option value="7" selected>iso (isolated)</option>');
    expect(renderTargets([], profiles, [], null, "")).toContain('<option value="block" selected>block (recommended)');
    expect(renderProfiles([{ ...profiles[1], isolated: true }], { ...profiles[1], isolated: true })).toContain('<span class="tag">isolated</span>');
    const e = renderTargets(targets, profiles, creds, targets[0], "✖ no");
    expect(e).toContain("blank = keep");
    expect(e).toContain('data-test-result class="err"');
  });

  test("renderJobs / renderCache / renderSettings", () => {
    expect(renderUsage(null)).toBe("");
    expect(renderFlaky(null)).toBe("");
    expect(renderSlowSteps(null)).toBe("");
    expect(renderSlowSteps([])).toContain("no slowdowns");
    const sl = renderSlowSteps([{ repo: "o/r", workflow: "CI", job: "build", step: "Run npm ci", recent: 84.4, baseline: 60, change: 0.41, samples: 5 }]);
    expect(sl).toContain("CI › build");
    expect(sl).toContain('1m 0s → <span class="warn">1m 24s</span>');
    expect(sl).toContain("+41%");
    expect(renderFlaky([])).toContain("needs the GitHub webhook");
    const fl = renderFlaky([{ repo: "o/r", workflow: "CI", job: "<t>", commits: 2, lastAt: 0, lastSha: "abcdef1234" }]);
    expect(fl).toContain("&lt;t&gt;");
    expect(fl).toContain("abcdef1 · ");
    expect(fl).toContain('<td class="r warn">2</td>');
    const u = renderUsage({ days: 30, pricePerMinute: 0.008, totals: [{ target: "o/<r>", jobs: 3, minutes: 12.5, hostedCost: 0.1 }], total: { jobs: 3, minutes: 12.5, hostedCost: 0.1 } });
    expect(u).toContain("usage · last 30 days");
    expect(u).toContain('href="/api/usage.csv?days=30"');
    expect(u).toContain("o/&lt;r&gt;");
    expect(u).toContain("$0.10");
    expect(u).toContain("hosted equivalent @ $0.008/min");
    expect(renderUsage({ days: 7, pricePerMinute: 0.008, totals: [], total: { jobs: 0, minutes: 0, hostedCost: 0 } })).toContain("no finished jobs yet");
    expect(renderJobs([], null)).toContain("no jobs yet");
    const d = renderJobs(jobs, { jobName: "build", target: "o/r", log: "ok\n✖ failed" });
    expect(d).toContain("data-job-log");
    expect(d).toContain('class="ok">succeeded');
    expect(d).toContain('class="">weird');
    expect(renderJobs([{ ...jobs[0], status: "infra" }], null)).toContain('class="warn">infra');
    expect(renderCache({ ttlDays: 0, images: [], disk: {} }, NOW)).toContain("no cached images");
    // source, last use and rebuild (#87)
    const pre = renderCache({ ttlDays: 7, disk: {}, images: [{ ref: "ghaar-cache/universal:latest", size: "20GB", createdAt: NOW - 3600_000, expiresAt: NOW + 86_400_000, profile: { id: 1, name: "universal", prewarmable: true }, prewarm: { state: "ready", steps: 5 }, lastUsedAt: NOW - 60_000 }] }, NOW);
    expect(pre).toContain("pre-warmed: 5 setup step(s) · ready · last used 1m 0s ago");
    expect(pre).toContain('data-action="profile-prewarm" data-id="1"');
    const job = renderCache({ ttlDays: 7, disk: {}, images: [{ ref: "ghaar-cache/x:latest", size: "1GB", createdAt: NOW, expiresAt: NOW + 1, profile: { id: 2, name: "x", prewarmable: false }, prewarm: null, lastUsedAt: null }] }, NOW);
    expect(job).toContain("committed after a job · last used not yet");
    expect(job).not.toContain("profile-prewarm");
    // LAN actions/cache stats (#21)
    expect(renderActionsCache(null)).toBe("");
    expect(renderActionsCache({ enabled: false })).toContain("using GitHub's cache");
    expect(renderActionsCache({ enabled: true, entries: 3, bytes: 2048, maxBytes: 10 * 1024 ** 3, hits: 3, misses: 1 })).toContain("3 entries · 2.0 KB of 10.0 GB · 75% hit rate (3/4)");
    expect(renderActionsCache({ enabled: true, entries: 0, bytes: 0, maxBytes: 1024, hits: 0, misses: 0 })).toContain("no lookups yet");
    expect(renderCache({ ttlDays: 0, images: [], disk: {}, actionsCache: { enabled: false } }, NOW)).toContain("data-actions-cache");
    const c = renderCache(cache, NOW);
    expect(c).toContain("expired");
    expect(c).toContain("left");
    expect(c).toContain(".cache/toolcache");
    const st = renderSettings(settings);
    expect(st).toContain('GLOBAL_MAX_RUNNERS <span class="tag" title="where this value comes from">default</span>');
    expect(st).toContain('name="globalMaxRunners" type="number" min="1" value="4"');
    // secrets: never sent to the browser, never a password-type input
    expect(st).toContain('name="webhookSecret" type="text" class="secret" autocomplete="off" spellcheck="false" value="" placeholder="set — leave blank to keep"');
    expect(renderSettings([{ ...settings[2], value: "" }])).toContain('placeholder="not set"');
    expect(st).toContain('placeholder="https://ntfy.sh/x"');
    expect(st).toContain('name="autoAddNewRepos" > AUTO_ADD_NEW_REPOS');
    expect(st).toContain(">/srv/data<");
    expect(st).toContain(">detected<");
    expect(st).toContain('<span class="dim">unset</span>');
    expect(renderSettings([{ ...settings[4], value: true }])).toContain('name="autoAddNewRepos" checked');
    expect(renderSettings([{ key: "x", env: "X", type: "string", editable: false, value: null, source: "default" }])).toContain("unset");
  });

  test("parseHash", () => {
    expect(parseHash("")).toBeNull();
    expect(parseHash("#nope")).toBeNull();
    expect(parseHash("#jobs")).toEqual({ tab: "jobs", flash: "", pick: false });
    expect(parseHash("#targets:pick")).toEqual({ tab: "targets", flash: "github app connected — choose which repositories GHAAR should serve", pick: true });
    expect(parseHash("#targets:synced:3")).toEqual({ tab: "targets", flash: "github app connected — 3 new target(s) added", pick: false });
    expect(parseHash("#targets:error:GitHub%20500%3A%20x")).toEqual({ tab: "targets", flash: "github app: GitHub 500: x", pick: false });
  });

  test("formData reads checkboxes and values, skips unnamed", () => {
    const host = doc.createElement("div");
    host.innerHTML = `<form><input name="a" value="x"><input type="checkbox" name="b" checked><input type="checkbox" name="c"><button>go</button></form>`;
    expect(formData(host.querySelector("form")!)).toEqual({ a: "x", b: true, c: false });
  });
});type Route = (body: any) => { status?: number; body: any } | Promise<{ status?: number; body: any }>;

class Harness {
  routes = new Map<string, Route>();
  calls: { method: string; path: string; body: any }[] = [];
  intervals: (() => void)[] = [];
  cleared = 0;
  confirmAnswer = true;
  es: any[] = [];
  ws: any[] = [];
  root = doc.createElement("div");
  app: App;
  constructor(hash?: string) {
    doc.body.innerHTML = "";
    doc.body.appendChild(this.root);
    const self = this;
    class FakeES {
      onmessage: ((ev: { data: string }) => void) | null = null;
      closed = false;
      constructor(readonly url: string) {
        self.es.push(this);
      }
      close() {
        this.closed = true;
      }
    }
    const deps: AppDeps = {
      fetch: (async (path: string, init: RequestInit) => {
        const method = init.method!;
        const raw = init.body as string | undefined;
        const body = raw === undefined ? undefined : (init.headers as Record<string, string>)["Content-Type"] === "application/yaml" ? raw : JSON.parse(raw);
        this.calls.push({ method, path, body });
        const r = this.routes.get(`${method} ${path}`) ?? this.routes.get(`${method} ${path.split("?")[0]}`);
        const out = r ? await r(body) : { status: 404, body: {} };
        return new Response(JSON.stringify(out.body), { status: out.status ?? 200 });
      }) as any,
      EventSource: FakeES as any,
      WebSocket: class {
        onmessage: ((ev: { data: string }) => void) | null = null;
        onclose: (() => void) | null = null;
        sent: string[] = [];
        closed = false;
        constructor(readonly url: string) {
          self.ws.push(this);
        }
        send(x: string) {
          this.sent.push(x);
        }
        close() {
          this.closed = true;
        }
      } as any,
      wsBase: "ws://ghaar.test",
      setInterval: ((fn: () => void) => {
        this.intervals.push(fn);
        return 42;
      }) as any,
      clearInterval: (() => {
        this.cleared++;
      }) as any,
      confirm: () => this.confirmAnswer,
      hash,
    };
    this.app = new App(this.root as unknown as HTMLElement, deps);
  }
  on(key: string, r: Route | any) {
    this.routes.set(key, typeof r === "function" ? r : () => ({ body: r }));
    return this;
  }
  authed() {
    return this.on("GET /api/auth/state", { authenticated: true, setupRequired: false })
      .on("GET /api/status", status())
      .on("GET /api/profiles", profiles)
      .on("GET /api/targets", targets)
      .on("GET /api/credentials", creds)
      .on("GET /api/jobs?limit=200", jobs)
      .on("GET /api/flaky", [])
      .on("GET /api/slow-steps", [])
      .on("GET /api/usage?days=30", { days: 30, pricePerMinute: 0.008, totals: [{ target: "o/r", jobs: 3, minutes: 12.5, hostedCost: 0.1 }], total: { jobs: 3, minutes: 12.5, hostedCost: 0.1 }, rows: [] })
      .on("GET /api/cache", cache)
      .on("GET /api/settings/schema", settings)
      .on("GET /api/tokens", [])
      .on("GET /api/setup", { github: true, targets: 1, verified: true, dismissed: false })
      .on("GET /api/github-app", { configured: false, suggestedBaseUrl: "http://localhost" });
  }
  q(sel: string) {
    return this.root.querySelector(sel) as unknown as HTMLElement;
  }
  async click(sel: string) {
    const el = this.q(sel);
    if (!el) throw new Error(`no element ${sel}`);
    el.click();
    await settle();
  }
  async submit(sel: string) {
    const f = this.q(sel) as HTMLFormElement;
    f.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
    await settle();
  }
  last(path: string) {
    return [...this.calls].reverse().find((c) => c.path === path && c.method !== "GET");
  }
}

describe("App", () => {
  let H: Harness;
  beforeEach(() => {
    H = new Harness();
  });

  test("unauthenticated boot shows setup; setup error then success", async () => {
    let ok = false;
    H.on("GET /api/auth/state", () => ({ body: ok ? { authenticated: true } : { authenticated: false, setupRequired: true } }))
      .on("POST /api/auth/setup", (b: any) => (b.password === "good-pass" ? ((ok = true), { body: { ok: true } }) : { status: 400, body: { error: "too short" } }))
      .on("GET /api/status", status());
    await H.app.boot();
    expect(H.q('[data-form="setup"]')).toBeTruthy();
    expect(H.app.render()).toBeUndefined(); // not authed: no-op
    (H.q('input[name="password"]') as HTMLInputElement).value = "x";
    await H.submit('[data-form="setup"]');
    expect(H.q("[data-error]").textContent).toBe("too short");
    (H.q('input[name="password"]') as HTMLInputElement).value = "good-pass";
    (H.q('input[name="password"]') as HTMLInputElement).focus(); // as in a real browser after typing
    await H.submit('[data-form="setup"]');
    expect(H.app.authed).toBe(true);
    expect(H.q("[data-capacity]")).toBeTruthy();
  });

  test("login screen and error falls back to HTTP status", async () => {
    H.on("GET /api/auth/state", { authenticated: false, setupRequired: false }).on("POST /api/auth/login", () => ({ status: 403, body: {} }));
    await H.app.boot();
    expect(H.q('[data-form="login"]')).toBeTruthy();
    await H.submit('[data-form="login"]');
    expect(H.q("[data-error]").textContent).toBe("HTTP 403");
  });

  test("authed boot: SSE logs, cap, stick-to-bottom, status polling", async () => {
    H.authed();
    await H.app.boot();
    expect(H.es[0].url).toBe("/api/logs/stream");
    const es = H.es[0];
    es.onmessage({ data: JSON.stringify({ seq: 1, ts: NOW, runner: "ghaar-a", line: "[ghaar] hello" }) });
    expect(H.q("[data-logs]").textContent).not.toContain("hello"); // batched, not drawn per line
    H.intervals[1]!();
    expect(H.q("[data-logs]").textContent).toContain("hello");
    H.q("[data-logs]").innerHTML = "";
    H.intervals[1]!(); // nothing new: no redraw
    expect(H.q("[data-logs]").textContent).toBe("");
    H.app.logs.length = 0;
    for (let i = 0; i < 3000; i++) H.app.logs.push({ seq: i, ts: NOW, runner: "r", line: "[ghaar] x" });
    es.onmessage({ data: JSON.stringify({ seq: 9, ts: NOW, runner: "r", line: "[ghaar] y" }) });
    H.intervals[1]!();
    expect(H.app.logs.length).toBe(3000);
    expect(H.app.logs.at(-1)!.line).toBe("[ghaar] y");
    // non-stick: pretend scrolled up
    const el = H.q("[data-logs]") as any;
    Object.defineProperty(el, "scrollHeight", { value: 1000, configurable: true });
    Object.defineProperty(el, "clientHeight", { value: 100, configurable: true });
    el.scrollTop = 0;
    H.app.renderLogs();
    expect(el.scrollTop).toBe(0);
    // poll
    H.on("GET /api/status", status({ capacity: { active: 2, standby: 0, max: 4 } }));
    H.intervals[0]!();
    await settle();
    expect(H.q("[data-capacity]").textContent).toContain("2 active");
    // poll error swallowed
    H.on("GET /api/status", () => ({ status: 500, body: { error: "x" } }));
    await H.app.refreshStatus();
    // other tabs: only the top bar is refreshed (stale "paused" after a restart); no logs element
    await H.click('[data-tab="jobs"]');
    const main = H.q("main")!.innerHTML;
    H.on("GET /api/status", status({ watcher: { ...status().watcher, running: false } }));
    await H.app.refreshStatus();
    expect(H.q("[data-meta]").textContent).toContain("paused");
    H.on("GET /api/status", status());
    await H.app.refreshStatus();
    expect(H.q("[data-meta]").textContent).toContain("polling");
    expect(H.q("main")!.innerHTML).toBe(main);
    H.app.renderLogs();
  });

  test("log panel survives the 2s refresh (scroll position kept), appends only new lines, trims to 3000", async () => {
    H.authed();
    await H.app.boot();
    const es = H.es[0];
    const send = (seq: number, runner = "r", line = `[ghaar] l${seq}`) => es.onmessage({ data: JSON.stringify({ seq, ts: NOW, runner, line }) });
    send(1);
    H.intervals[1]!();
    const el = H.q("[data-logs]") as any;
    expect(el.textContent).toContain("l1");
    expect(el.querySelector("[data-empty]")).toBeNull();
    el.scrollTop = 7; // operator scrolled up to read
    el.dataset.marker = "same";
    H.intervals[0]!(); // status poll re-renders the dashboard
    await settle();
    const again = H.q("[data-logs]") as any;
    expect(again.dataset.marker).toBe("same");
    expect(again.scrollTop).toBe(7);
    // only new lines are drawn; a runner's pre-listening banner stays hidden
    again.firstElementChild.dataset.old = "1";
    send(2);
    send(3, "ghaar-b", "Self-hosted runner banner");
    H.intervals[1]!();
    expect(again.querySelector("[data-old]")).not.toBeNull();
    expect(again.textContent).toContain("l2");
    expect(again.textContent).not.toContain("banner");
    send(4, "ghaar-b", "still banner");
    H.intervals[1]!(); // nothing visible to add
    expect(again.childElementCount).toBe(2);
    // never more than 3000 lines in the DOM
    for (let i = 5; i < 3010; i++) send(i);
    H.intervals[1]!();
    expect(again.childElementCount).toBe(3000);
    expect(again.lastElementChild.textContent).toContain("l3009");
    // same filter ("all runners" again): kept; a different runner filter rebuilds the panel from scratch
    await H.click('[data-action="filter"][data-runner=""]');
    expect((H.q("[data-logs]") as any).dataset.marker).toBe("same");
    (H.app as any).filter = "ghaar-b";
    H.app.render();
    const rebuilt = H.q("[data-logs]") as any;
    expect(rebuilt.dataset.marker).toBeUndefined();
    expect(rebuilt.textContent).toContain("no log output yet");
  });

  test("render skips when a form input is focused", async () => {
    H.authed();
    await H.app.boot();
    await H.click('[data-tab="settings"]');
    const inp = H.q('input[name="pollInterval"]') as HTMLInputElement;
    inp.focus();
    H.app.flash = "should not appear";
    H.app.render();
    expect(H.q("[data-flash]")).toBeNull();
    inp.blur();
  });

  test("tabs render each view; empty dashboard/cache/settings; fetch error flashes", async () => {
    H.authed();
    await H.app.boot();
    for (const t of ["profiles", "targets", "jobs", "cache", "settings", "dashboard"]) {
      await H.click(`[data-tab="${t}"]`);
      expect(H.app.tab).toBe(t as any);
    }
    H.on("GET /api/cache", () => ({ status: 500, body: { error: "cache down" } }));
    (H.app as any).data = {};
    await H.app.show("cache");
    expect(H.q("[data-flash]").textContent).toBe("cache down");
    H.on("GET /api/settings/schema", () => ({ status: 500, body: { error: "s down" } }));
    await H.app.show("settings");
    H.app.status = null;
    H.on("GET /api/status", () => ({ status: 500, body: { error: "st" } }));
    await H.app.show("dashboard");
    expect(H.q("main")!.innerHTML).toBe("");
  });

  test("401 on an authed request re-boots to the login screen", async () => {
    H.authed();
    await H.app.boot();
    H.on("GET /api/auth/state", { authenticated: false, setupRequired: false }).on("GET /api/jobs?limit=200", () => ({ status: 401, body: { error: "unauthorized" } }));
    await H.click('[data-tab="jobs"]');
    expect(H.es[0].closed).toBe(true);
    expect(H.cleared).toBe(2); // status poll + log flush
    expect(H.q('[data-form="login"]')).toBeTruthy();
  });

  test("dashboard actions", async () => {
    H.authed()
      .on("POST /api/actions/drain", { ok: true })
      .on("POST /api/actions/resume", { ok: true })
      .on("POST /api/actions/kill-all", { ok: true })
      .on("POST /api/actions/spawn", () => ({ status: 409, body: { error: "at capacity" } }))
      .on("POST /api/auth/logout", { ok: true })
      .on("POST /api/actions/prepull", { pulling: true })
      .on("GET /api/status", status({ runners: [{ name: "ghaar-a", kind: "standby", profile: "universal", startedAt: NOW }] }));
    await H.app.boot();
    await H.click('[data-action="filter"][data-runner="ghaar-a"]');
    expect(H.app.filter).toBe("ghaar-a");
    await H.click('[data-action="filter"][data-runner=""]');
    expect(H.app.filter).toBeNull();
    await H.click('[data-action="drain"]');
    expect(H.q("[data-flash]").textContent).toContain("Draining");
    H.on("GET /api/status", status({ draining: true }));
    await H.app.show("dashboard");
    await H.click('[data-action="resume"]');
    expect(H.app.flash).toBe("Resumed.");
    H.confirmAnswer = false;
    await H.click('[data-action="kill-all"]');
    expect(H.last("/api/actions/kill-all")).toBeUndefined();
    H.confirmAnswer = true;
    await H.click('[data-action="kill-all"]');
    expect(H.app.flash).toBe("All runners killed.");
    await H.click('[data-action="spawn"]');
    expect(H.app.flash).toBe("at capacity");
    await H.click('[data-action="prepull"]');
    expect(H.app.flash).toContain("Pulling profile images");
    // clicks on non-action elements are ignored
    await H.click("main");
    await H.click('[data-action="logout"]');
    expect(H.last("/api/auth/logout")).toBeTruthy();
  });

  test("usability (#81): settings in sections with search, keyboard tab switching, dismissable toast, paused-profile card", async () => {
    expect(["globalMaxRunners", "ntfyUrl", "diskLowPct", "localCacheUrl", "pollInterval", "githubRoleMap", "hostedPricePerMinute"].map(settingGroup)).toEqual(["runners & capacity", "alerts", "disk & maintenance", "caching", "github", "github", "other"]);
    const html = renderSettings(settings);
    expect(html).toContain('<div class="wide hi" data-group>runners & capacity</div>');
    expect(html).toContain("data-settings-search");
    // profile form: advanced fields folded away
    expect(renderProfiles(profiles, profiles[0])).toContain("data-profile-advanced");
    // paused profile card with a resume button
    const dash = renderDashboard(status({ crashPaused: [{ id: 1, name: "universal" }] }), [], null, NOW);
    expect(dash).toContain("data-paused");
    expect(dash).toContain('data-action="resume"');
    H.authed().on("POST /api/actions/resume", { ok: true });
    await H.app.boot();
    // g s → settings; "/" focuses the search; typing filters rows
    const key = (k: string, target: EventTarget = doc.body) => target.dispatchEvent(new (win as any).KeyboardEvent("keydown", { key: k, bubbles: true }));
    key("g");
    key("s");
    await settle();
    expect(H.app.tab).toBe("settings");
    key("/");
    const search = H.q("[data-settings-search]") as HTMLInputElement;
    expect(doc.activeElement).toBe(search);
    search.value = "ntfy";
    search.dispatchEvent(new (win as any).Event("input", { bubbles: true }));
    const rows = Array.from(H.root.querySelectorAll<HTMLElement>("[data-setting]"));
    expect(rows.filter((r) => !r.hidden).map((r) => r.dataset.setting!.split(" ")[0])).toEqual(["ntfy_url"]);
    // typing in a field never triggers shortcuts; other keys/modifiers do nothing
    key("g", search);
    key("d", search);
    key("x");
    key("g");
    key("x"); // unknown tab key
    doc.body.dispatchEvent(new (win as any).KeyboardEvent("keydown", { key: "g", ctrlKey: true, bubbles: true }));
    await settle();
    expect(H.app.tab).toBe("settings");
    key("g");
    key("d");
    await settle();
    expect(H.app.tab).toBe("dashboard");
    key("/"); // not on settings: nothing to focus
    // input events from other fields are ignored by the settings filter
    H.root.dispatchEvent(new (win as any).Event("input", { bubbles: true }));
    // toast: dismiss removes it
    H.app.flash = "saved";
    H.app.render();
    await H.click('[data-action="flash-dismiss"]');
    expect(H.q("[data-flash]")).toBeNull();
  });

  test("runs tab (#82): list → run with step timeline → log with folded groups and search → back", async () => {
    const run = { id: 3, repo: "o/r", workflow: "CI", title: "fix", branch: "main", event: "push", status: "completed", conclusion: "success", actor: "me", createdAt: NOW - 60_000, updatedAt: NOW, url: "https://gh/run/3" };
    expect(renderRuns([run, { ...run, id: 4, status: "in_progress", conclusion: null }, { ...run, id: 5, status: "queued", conclusion: null }, { ...run, id: 6, conclusion: "failure" }, { ...run, id: 7, conclusion: "weird" }], NOW)).toContain('data-action="run-open" data-repo="o/r" data-id="3"');
    expect(renderRuns([], NOW)).toContain("no runs yet");
    const detail = { run, jobs: [{ id: 9, name: "Pest", status: "completed", conclusion: "success", runner: "ghaar-1", ghaar: true, waitSec: 40, durationSec: 300, steps: [{ number: 1, name: "setup-php", status: "completed", conclusion: "success", durationSec: 21 }, { number: 2, name: "x", status: "completed", conclusion: "skipped", durationSec: null }], url: "" }, { id: 10, name: "queued", status: "queued", conclusion: null, runner: null, ghaar: false, waitSec: null, durationSec: null, steps: [], url: "" }] };
    const html = renderRun(detail);
    expect(html).toContain('<span class="tag">ghaar</span>');
    expect(html).toContain("waited 40s · ran 5m 0s");
    expect(html).toContain("no runner yet");
    expect(renderRun({ run, jobs: [] })).toContain("no jobs");
    expect(renderRunLog({ job: "Pest", sections: [] })).toContain("empty log");
    H.authed()
      .on("GET /api/runs?limit=30", [run])
      .on("GET /api/runs/o/r/3", detail)
      .on("GET /api/runs/o/r/jobs/9/log", [{ title: "", lines: ["start"] }, { title: "Run setup-php", lines: ["PHP 8.4 installed", "other"] }]);
    await H.app.boot();
    await H.click('[data-tab="runs"]');
    expect(H.q("main")!.textContent).toContain("workflow runs");
    await H.click('[data-action="run-open"]');
    expect(H.q("[data-job]")).not.toBeNull();
    await H.click('[data-action="run-log"][data-id="9"]');
    const search = H.q("[data-log-search]") as HTMLInputElement;
    search.value = "php 8.4";
    search.dispatchEvent(new (win as any).Event("input", { bubbles: true }));
    const visible = Array.from(H.root.querySelectorAll<HTMLElement>("[data-log-line]")).filter((l) => !l.hidden).map((l) => l.textContent);
    expect(visible).toEqual(["PHP 8.4 installed"]);
    expect((H.q("details[data-log-section]") as HTMLDetailsElement).open).toBe(true);
    search.value = "";
    search.dispatchEvent(new (win as any).Event("input", { bubbles: true }));
    expect((H.q("details[data-log-section]") as HTMLDetailsElement).open).toBe(false);
    await H.click('[data-action="run-back"]'); // log → run
    expect(H.q("[data-job]")).not.toBeNull();
    await H.click('[data-action="run-back"]'); // run → list
    expect(H.q('[data-action="run-open"]')).not.toBeNull();
  });

  test("start-latency breakdown (#86): stacked bar, dominant-phase hint, last-day summary", () => {
    expect(phasesLine(null)).toBe("");
    expect(phasesLine({ queue: null, container: null, boot: null, assign: null })).toBe("");
    const slow = phasesLine({ queue: 4, container: 95, boot: 6, assign: 2 });
    expect(slow).toContain('class="phase phase-container" style="flex:95"');
    expect(slow).toContain("mostly container start: starting the container is slow");
    expect(phasesLine({ queue: 3, container: 3, boot: 2, assign: 1 })).not.toContain("mostly"); // under 10 s: no hint
    expect(phasesLine({ queue: 0, container: 0, boot: null, assign: null })).toContain("flex:1"); // all-zero still draws
    const jobs = [
      { finishedAt: NOW - 1000, phases: { queue: 10, container: 90, boot: 5, assign: 1 } },
      { finishedAt: NOW - 2000, phases: { queue: 20, container: 100, boot: null, assign: 1 } },
      { finishedAt: NOW - 3 * 86_400_000, phases: { queue: 999, container: 999, boot: 9, assign: 9 } }, // too old
      { finishedAt: NOW, phases: null },
    ];
    const sum = phaseSummary(jobs, NOW);
    expect(sum).toContain("(2 jobs)");
    expect(sum).toContain("queued p50 10s / p95 20s");
    expect(sum).toContain("runner boot p50 5s / p95 5s");
    expect(phaseSummary([], NOW)).toBe("");
    expect(phaseSummary([{ finishedAt: NOW, phases: { queue: null, container: null, boot: null, assign: null } }], NOW)).toContain("(1 jobs): ");
    expect(renderJobs([], { jobName: "b", target: "o/r", log: "", phases: { queue: 1, container: 2, boot: 3, assign: 4 } })).toContain("data-phases");
  });

  test("settings show the notification log with mute buttons (#88)", async () => {
    expect(renderAlertLog(null, NOW)).toBe("");
    const html = renderAlertLog({ mutes: { "Job failed": NOW + 1800_000 }, log: [
      { at: NOW - 60_000, title: "Job failed: build", severity: "error", channels: ["slack"], errors: ["slack: HTTP 500"], note: "" },
      { at: NOW, title: "Disk low", severity: "warning", channels: [], errors: [], note: "quiet hours" },
      { at: NOW, title: "SLO", severity: "info", channels: "all", errors: [], note: "summary of 2" },
    ] }, NOW);
    expect(html).toContain("Job failed muted · 30m 0s left");
    expect(html).toContain('<span class="err">slack: HTTP 500</span>');
    expect(html).toContain('<span class="dim">quiet hours</span>');
    expect(html).toContain("all channels <span class=\"dim\">· summary of 2</span>");
    expect(renderAlertLog({ mutes: {}, log: [] }, NOW)).toContain("nothing sent yet");
    H.authed().on("GET /api/alerts/log", { mutes: {}, log: [{ at: NOW, title: "Job failed: x", severity: "error", channels: "all", errors: [], note: "" }] }).on("POST /api/alerts/mute", { ok: true });
    await H.app.boot();
    await H.click('[data-tab="settings"]');
    await H.click('[data-action="alert-mute"]');
    expect(H.last("/api/alerts/mute")!.body).toEqual({ kind: "Job failed", minutes: 60 });
  });

  test("history shows right-sizing recommendations (#54)", async () => {
    expect(renderRecommendations([])).toBe("");
    const html = renderRecommendations([{ target: "o/r", job: "build", kind: "undersized", runs: 6, message: "ran out of memory" }, { target: "o/r", job: "x", kind: "oversized", runs: 5, message: "m" }]);
    expect(html).toContain('<span class="err">undersized</span>');
    expect(html).toContain("right-sizing");
    H.authed().on("GET /api/recommendations", [{ target: "o/r", job: "build", kind: "set-limits", runs: 5, message: "cap it" }]);
    await H.app.boot();
    await H.click('[data-tab="jobs"]');
    expect(H.q("main")!.textContent).toContain("cap it");
  });

  test("job detail shows requested vs peak resources (#92)", () => {
    expect(resourcesLine(null)).toBe("");
    expect(resourcesLine({ peakCpu: 1.8, peakMemMb: 2560 })).toBe('<p class="dim" data-resources>peak 1.8 CPU / 2.5 GB</p>');
    const full = resourcesLine({ peakCpu: null, peakMemMb: null, reqCpu: 2.3, reqMemMb: 3200, reason: "p95 of 1 run(s) + 25%" });
    expect(full).toContain("requested 2.3 CPU / 3.1 GB · peak ? CPU / ?");
    expect(full).toContain("(p95 of 1 run(s) + 25%)");
    expect(renderJobs([], { jobName: "b", target: "o/r", log: "x", resources: { peakCpu: 1, peakMemMb: 1024 } })).toContain("data-resources");
  });

  test("dashboard shows storage warnings with the fix (#84)", () => {
    const html = renderDashboard(status({ storage: [{ name: "storage: docker data-root", status: "warn", detail: "/mnt/bulk/docker → sdb (btrfs)", fix: "move to an SSD" }] }), [], null, NOW);
    expect(html).toContain("data-storage");
    expect(html).toContain("<b>storage: docker data-root</b>");
    expect(html).toContain("Fix: move to an SSD");
    expect(renderDashboard(status(), [], null, NOW)).not.toContain("data-storage");
  });

  test("top bar shows an event-loop stall (#76)", () => {
    const s = status({ eventLoop: { lagMs: 10, maxLagMs: 2400 } });
    expect(renderMeta(s)).toContain('data-lag');
    expect(renderMeta(s)).toContain("stalled 2.4s");
    expect(renderMeta(status({ eventLoop: { lagMs: 0, maxLagMs: 300 } }))).not.toContain("data-lag");
  });

  test("profiles: pre-warm state in the cache column and a pre-warm button (#79)", async () => {
    const html = renderProfiles(profiles, null, { 1: { state: "warming", message: "running setup-php", at: NOW, steps: 1 } });
    expect(html).toContain('class="warn" title="running setup-php">pre-warm: warming');
    expect(html).toContain('data-action="profile-prewarm" data-id="1"');
    expect(html).not.toContain('data-action="profile-prewarm" data-id="2"'); // cache off: nothing to warm
    expect(renderProfiles([{ ...profiles[0], isolated: true }], null)).not.toContain("profile-prewarm");
    H.authed().on("POST /api/profiles/1/prewarm", { ok: true });
    await H.app.boot();
    await H.click('[data-tab="profiles"]');
    await H.click('[data-action="profile-prewarm"][data-id="1"]');
    expect(H.last("/api/profiles/1/prewarm")).toBeTruthy();
    expect(H.q("[data-flash]").textContent).toContain("Pre-warm started");
  });

  test("profiles: edit, cancel, delete, create, update", async () => {
    H.authed()
      .on("DELETE /api/profiles/2", { ok: true })
      .on("POST /api/profiles", { id: 3 })
      .on("PUT /api/profiles/2", { id: 2 });
    await H.app.boot();
    await H.click('[data-tab="profiles"]');
    await H.click('[data-action="profile-edit"][data-id="2"]');
    expect(H.app.editingProfile.name).toBe("gpu");
    await H.click('[data-action="profile-cancel"]');
    expect(H.app.editingProfile).toBeNull();
    H.confirmAnswer = false;
    await H.click('[data-action="profile-delete"][data-id="2"]');
    expect(H.last("/api/profiles/2")).toBeUndefined();
    H.confirmAnswer = true;
    await H.click('[data-action="profile-delete"][data-id="2"]');
    expect(H.app.flash).toBe("Profile deleted.");
    (H.q('input[name="name"]') as HTMLInputElement).value = "new";
    await H.submit('[data-form="profile"]');
    expect(H.last("/api/profiles")!.body).toMatchObject({ name: "new", autoCommitCache: true });
    await H.click('[data-action="profile-edit"][data-id="2"]');
    await H.submit('[data-form="profile"]');
    expect(H.last("/api/profiles/2")!.method).toBe("PUT");
    expect(H.app.flash).toBe("Profile saved.");
  });

  test("targets: edit, cancel, toggle, delete, cred delete, test-token, create, update", async () => {
    H.authed()
      .on("PUT /api/targets/1", { ok: true })
      .on("DELETE /api/targets/1", { ok: true })
      .on("DELETE /api/credentials/1", { ok: true })
      .on("POST /api/targets", { id: 3 });
    await H.app.boot();
    await H.click('[data-tab="targets"]');
    await H.click('[data-action="target-edit"][data-id="1"]');
    expect(H.app.editingTarget.name).toBe("o/r");
    await H.click('[data-action="target-cancel"]');
    expect(H.app.editingTarget).toBeNull();
    await H.click('[data-action="target-toggle"][data-id="1"]');
    expect(H.last("/api/targets/1")!.body.enabled).toBe(false);
    H.confirmAnswer = false;
    await H.click('[data-action="target-delete"][data-id="1"]');
    await H.click('[data-action="cred-delete"][data-id="1"]');
    expect(H.last("/api/credentials/1")).toBeUndefined();
    H.confirmAnswer = true;
    await H.click('[data-action="target-delete"][data-id="1"]');
    expect(H.app.flash).toBe("Target removed.");
    await H.click('[data-action="cred-delete"][data-id="1"]');
    expect(H.app.flash).toBe("Credential deleted.");

    // test-token: ok with new token, fail with saved credential, then a thrown error
    H.on("POST /api/targets/test-token", (b: any) => ({ body: { ok: !!b.token, message: b.token ? "fine" : "missing scope" } }));
    (H.q('input[name="name"]') as HTMLInputElement).value = "o/new";
    (H.q('input[name="token"]') as HTMLInputElement).value = "ghp_x";
    await H.click('[data-action="test-token"]');
    expect(H.q("[data-test-result]").textContent).toBe("✔ fine");
    expect(H.app.editingTarget.name).toBe("o/new");
    (H.q('select[name="credentialId"]') as HTMLSelectElement).value = "1";
    (H.q('input[name="token"]') as HTMLInputElement).value = "";
    await H.click('[data-action="test-token"]');
    expect(H.last("/api/targets/test-token")!.body.credentialId).toBe(1);
    expect(H.app.testResult).toBe("✖ missing scope");
    H.on("POST /api/targets/test-token", () => ({ status: 400, body: { error: "bad" } }));
    await H.click('[data-action="test-token"]');
    expect(H.app.testResult).toBe("✖ bad");

    // create (editingTarget has no id → POST), credentialId set
    await H.submit('[data-form="target"]');
    expect(H.last("/api/targets")!.body).toMatchObject({ name: "o/new", credentialId: 1, profileId: 1, enabled: true });
    expect(H.app.testResult).toBe("");
    // update without credential
    await H.click('[data-action="target-edit"][data-id="1"]');
    (H.q('select[name="credentialId"]') as HTMLSelectElement).value = "";
    await H.submit('[data-form="target"]');
    expect(H.last("/api/targets/1")!.body.credentialId).toBeNull();
    expect(H.app.flash).toBe("Target saved.");
  });

  test("test-token with no prior editing target", async () => {
    H.authed().on("POST /api/targets/test-token", { ok: true, message: "ok" });
    await H.app.boot();
    await H.click('[data-tab="targets"]');
    await H.click('[data-action="test-token"]');
    expect(H.app.editingTarget.credentialId).toBeNull();
  });

  test("jobs, cache, settings actions", async () => {
    H.authed()
      .on("GET /api/jobs/7", { id: 7, jobName: "build", target: "o/r", log: "line" })
      .on("POST /api/cache/clear", { ok: true })
      .on("PUT /api/settings", { ok: true });
    await H.app.boot();
    await H.click('[data-tab="jobs"]');
    await H.click('[data-action="job-open"][data-id="7"]');
    expect(H.q("[data-job-log]").textContent).toBe("line");
    await H.click('[data-action="job-close"]');
    expect(H.app.jobDetail).toBeNull();

    await H.click('[data-tab="cache"]');
    await H.click('[data-action="cache-clear-image"]');
    expect(H.last("/api/cache/clear")!.body).toEqual({ image: "ghaar-cache/universal:latest" });
    await H.click('[data-action="cache-clear-disk"]');
    expect(H.last("/api/cache/clear")!.body).toEqual({ disk: true });
    H.confirmAnswer = false;
    await H.click('[data-action="cache-clear-all"]');
    expect(H.last("/api/cache/clear")!.body).toEqual({ disk: true });
    H.confirmAnswer = true;
    await H.click('[data-action="cache-clear-all"]');
    expect(H.last("/api/cache/clear")!.body).toEqual({ all: true });

    await H.click('[data-tab="settings"]');
    await H.submit('[data-form="settings"]');
    expect(H.last("/api/settings")!.body.globalMaxRunners).toBe("4");
    expect("webhookSecret" in H.last("/api/settings")!.body).toBe(false); // blank secret = keep
    (H.q('input[name="webhookSecret"]') as HTMLInputElement).value = "newsecret";
    await H.submit('[data-form="settings"]');
    expect(H.last("/api/settings")!.body.webhookSecret).toBe("newsecret");
    expect(H.app.flash).toBe("Settings saved.");
    H.on("POST /api/settings/test-alert", (b: any) => ({ body: { ok: true, errors: [], results: [{ channel: b.channel, ok: true, error: null }] } }));
    await H.click('[data-action="test-alert"][data-channel="slack"]');
    expect(H.last("/api/settings/test-alert")!.body).toEqual({ channel: "slack" });
    expect(H.app.flash).toBe("Test alert · slack: sent ✔");
    H.on("POST /api/settings/test-alert", { ok: false, errors: ["discord: HTTP 404"], results: [{ channel: "discord", ok: false, error: "HTTP 404" }] });
    await H.click('[data-action="test-alert"][data-channel="discord"]');
    expect(H.app.flash).toBe("Test alert · discord: HTTP 404");
    expect(H.q('[data-action="test-alert"][data-channel="ntfy"]')).toBeTruthy();
  });

  test("github app: post-install hash opens targets with a flash; sync; disconnect", async () => {
    H = new Harness("#targets:synced:2");
    const connected = {
      configured: true, slug: "ghaar-x", htmlUrl: "https://gh/apps/ghaar-x", installUrl: "https://gh/apps/ghaar-x/installations/new", error: null,
      installations: [{ id: 1, account: "acme", type: "Organization", selection: "all" }],
    };
    H.authed().on("GET /api/github-app", connected).on("POST /api/github-app/sync", { added: ["acme", "me/x"], installations: [] }).on("DELETE /api/github-app", { ok: true });
    await H.app.boot();
    expect(H.app.tab).toBe("targets");
    expect(H.q("[data-flash]").textContent).toBe("github app connected — 2 new target(s) added");
    expect(H.root.innerHTML).toContain("install / change repo access");
    await H.click('[data-action="app-sync"]');
    expect(H.app.flash).toBe("synced: 2 new target(s)");
    H.confirmAnswer = false;
    await H.click('[data-action="app-disconnect"]');
    expect(H.last("/api/github-app")).toBeUndefined();
    H.confirmAnswer = true;
    await H.click('[data-action="app-disconnect"]');
    expect(H.last("/api/github-app")!.method).toBe("DELETE");
    expect(H.app.flash).toBe("GitHub App disconnected.");
  });

  test("github apps (#75): one row per app with owner and its own install link; disconnect removes just that one; add-another form", async () => {
    const two = {
      configured: true, slug: "ghaar-x", htmlUrl: "h", installUrl: "i", error: null, suggestedBaseUrl: "http://h:8080",
      installations: [{ id: 1, account: "me", type: "User", selection: "all" }, { id: 2, account: "acme", type: "Organization", selection: "all" }],
      apps: [
        { id: 42, slug: "ghaar-x", owner: null, htmlUrl: "https://gh/apps/ghaar-x", installUrl: "https://gh/apps/ghaar-x/installations/new", error: null },
        { id: 7, slug: "ghaar-acme", owner: "acme", htmlUrl: "https://gh/apps/ghaar-acme", installUrl: "https://gh/apps/ghaar-acme/installations/new", error: "Bad credentials" },
      ],
    };
    const html = renderGitHubApp(two);
    expect(html).toContain('href="https://gh/apps/ghaar-acme/installations/new"');
    expect(html).toContain('<td>acme</td>');
    expect(html).toContain('<span class="dim">personal</span>');
    expect(html).toContain('<span class="err">Bad credentials</span>');
    expect(html).toContain("data-add-app");
    expect(html).toContain('value="http://h:8080"');
    H.authed().on("GET /api/github-app", two).on("DELETE /api/github-app?app=7", { ok: true });
    await H.app.boot();
    await H.click('[data-tab="targets"]');
    H.confirmAnswer = true;
    await H.click('[data-action="app-disconnect"][data-id="7"]');
    expect(H.last("/api/github-app?app=7")!.method).toBe("DELETE");
  });

  test("github app: connect posts the manifest to GitHub in a real form; errors flash", async () => {
    H.authed();
    await H.app.boot();
    await H.click('[data-tab="targets"]');
    const proto = (win as any).HTMLFormElement.prototype;
    const orig = proto.submit;
    const submitted: any[] = [];
    proto.submit = function (this: any) {
      submitted.push({ method: this.method, action: this.action, manifest: this.querySelector("input").value, name: this.querySelector("input").name });
    };
    try {
      (H.q('input[name="owner"]') as HTMLInputElement).value = "acme";
      H.on("POST /api/github-app/manifest", (b: any) => ({ body: { action: "https://gh/settings/apps/new?state=s", manifest: JSON.stringify({ seen: b }) } }));
      await H.submit('[data-form="github-app"]');
      expect(submitted).toEqual([{ method: "post", action: "https://gh/settings/apps/new?state=s", name: "manifest", manifest: JSON.stringify({ seen: { baseUrl: "http://localhost", owner: "acme" } }) }]);
      H.on("POST /api/github-app/manifest", () => ({ status: 400, body: { error: "baseUrl must be an absolute URL" } }));
      await H.submit('[data-form="github-app"]');
      expect(H.q("[data-flash]").textContent).toBe("baseUrl must be an absolute URL");
      expect(submitted).toHaveLength(1);
    } finally {
      proto.submit = orig;
    }
  });  test("webhooks: save public URL to GitHub and resend last delivery", async () => {
    const connected = {
      configured: true, slug: "s", htmlUrl: "https://gh/apps/s", installUrl: "i", settingsUrl: "p", error: null, installations: [],
      webhook: { url: "http://localhost:8080/api/webhooks/github", subscribed: true, deliveries: [], lastAt: null, count: 0, healthy: false, pollSeconds: 3 },
    };
    H.authed()
      .on("GET /api/github-app", connected)
      .on("POST /api/github-app/webhook", (b: any) => ({ body: { url: `${b.publicUrl}/api/webhooks/github` } }))
      .on("POST /api/github-app/webhook/test", { ok: true });
    await H.app.boot();
    await H.click('[data-tab="targets"]');
    (H.q('input[name="publicUrl"]') as HTMLInputElement).value = "https://t.trycloudflare.com";
    await H.submit('[data-form="webhook-url"]');
    expect(H.last("/api/github-app/webhook")!.body).toEqual({ publicUrl: "https://t.trycloudflare.com" });
    expect(H.app.flash).toBe("Webhook URL saved on GitHub.");
    await H.click('[data-action="webhook-test"]');
    expect(H.last("/api/github-app/webhook/test")).toBeTruthy();
    expect(H.app.flash).toContain("resend the last delivery");
  });  test("repo picker: opens after install (#targets:pick), adds checked rows with the chosen profile, close", async () => {
    H = new Harness("#targets:pick");
    const avail = [
      { installationId: 2, account: "me", type: "User", entries: [
        { kind: "repo", name: "me/a", installationId: 2, targetId: 1, enabled: true },
        { kind: "repo", name: "me/b", installationId: 2, targetId: null, enabled: null },
        { kind: "repo", name: "me/c", installationId: 2, targetId: 3, enabled: false },
      ] },
      { installationId: 1, account: "acme", type: "Organization", entries: [{ kind: "org", name: "acme", installationId: 1, targetId: null, enabled: null }] },
    ];
    H.authed()
      .on("GET /api/github-app", { configured: true, slug: "s", htmlUrl: "", installUrl: "", settingsUrl: "", error: null, installations: [], webhook: null })
      .on("GET /api/github-app/available", avail)
      .on("POST /api/github-app/select", (b: any) => ({ body: { added: b.picks.map((p: any) => p.name) } }));
    await H.app.boot();
    expect(H.q("[data-flash]").textContent).toContain("choose which repositories");
    expect(H.q('input[value="repo:me/a"]').hasAttribute("disabled")).toBe(true);
    expect(H.root.innerHTML).toContain("whole org");
    expect(H.root.innerHTML).toContain(">served<");
    expect(H.root.innerHTML).toContain(">disabled<");
    (H.q('input[value="org:acme"]') as HTMLInputElement).checked = false;
    await H.submit('[data-form="pick"]');
    expect(H.last("/api/github-app/select")!.body).toEqual({ picks: [{ kind: "repo", name: "me/b" }], profileId: 1 });
    expect(H.app.flash).toBe("added 1 target(s)");
    expect(H.q('[data-form="pick"]')).toBeNull();
    await H.click('[data-action="app-pick"]');
    expect(H.q('[data-form="pick"]')).toBeTruthy();
    await H.click('[data-action="picker-close"]');
    expect(H.q('[data-form="pick"]')).toBeNull();
    H.on("GET /api/github-app/available", () => ({ status: 400, body: { error: "no GitHub App is connected" } }));
    await H.click('[data-action="app-pick"]');
    expect(H.app.flash).toBe("no GitHub App is connected");
    expect(renderPicker([], [])).toContain("can't access any repositories");
    expect(renderPicker(null, [])).toBe("");
  });  test("verify panel: opens per target, polls while on the targets tab, shows each step, closes", async () => {
    let state: any = { yaml: "runs-on: [self-hosted-autoscale]", state: "waiting", runner: null, job: null };
    H.authed().on("GET /api/targets/1/verify", () => ({ body: state }));
    await H.app.boot();
    await H.click('[data-tab="targets"]');
    await H.click('[data-action="target-verify"][data-id="1"]');
    expect(H.calls.some((x) => x.path.startsWith("/api/targets/1/verify?since="))).toBe(true);
    expect(H.q("[data-verify]").textContent).toContain("verify o/r");
    expect(H.q("[data-verify]").innerHTML).toContain('<span class="warn">…</span> waiting for a queued job');
    state = { ...state, state: "assigned", runner: "ghaar-9" };
    H.intervals[0]!();
    await settle();
    expect(H.q("[data-verify]").innerHTML).toContain("runner assigned <span class=\"dim\">ghaar-9</span>");
    state = { ...state, state: "succeeded", job: { id: 5, status: "succeeded", jobName: "check" } };
    H.intervals[0]!();
    await settle();
    expect(H.q("[data-verify]").innerHTML).toContain('<span class="ok">✔</span> job succeeded');
    H.on("GET /api/targets/1/verify", () => ({ status: 500, body: { error: "x" } }));
    H.intervals[0]!(); // transient error swallowed, panel kept
    await settle();
    expect(H.q("[data-verify]")).toBeTruthy();
    await H.click('[data-action="verify-close"]');
    expect(H.q("[data-verify]")).toBeNull();
    expect(renderVerify("t", null)).toContain("loading");
    expect(renderVerify("t", { yaml: "", state: "failed", runner: null, job: { id: 7 } })).toContain("job failed — see history #7");
    expect(renderVerify("t", { yaml: "", state: "failed", runner: null, job: null })).toContain("✖ job failed</li>");
  });  test("first-run wizard: opens on boot when incomplete, walks the steps, banner elsewhere, skip (#1)", async () => {
    let setupState: any = { github: false, targets: 0, verified: false, dismissed: false };
    H.authed()
      .on("GET /api/setup", () => ({ body: setupState }))
      .on("GET /api/targets", () => ({ body: setupState.targets ? targets : [] }))
      .on("GET /api/github-app/available", [{ installationId: 2, account: "me", type: "User", entries: [{ kind: "repo", name: "me/b", installationId: 2, targetId: null, enabled: null }] }])
      .on("POST /api/setup/dismiss", () => ((setupState = { ...setupState, dismissed: true }), { body: { ok: true } }))
      .on("GET /api/targets/1/verify", { yaml: "y", state: "waiting", runner: null, job: null });
    await H.app.boot();
    expect(H.app.tab).toBe("setup");
    const page = () => H.q("main")!.innerHTML;
    expect(page()).toContain('<span class="ok">✔</span> admin password');
    expect(page()).toContain('data-form="github-app"'); // step 2 open: connect form
    expect(page()).toContain("prefer a personal access token");
    expect(page()).toContain("connect github first.");
    expect(page()).not.toContain('data-action="app-pick"');
    // github connected → step 3 offers the picker
    setupState = { ...setupState, github: true };
    H.on("GET /api/github-app", { configured: true, slug: "ghaar-x", htmlUrl: "", installUrl: "", settingsUrl: "", error: null, installations: [], webhook: null });
    await H.app.show("setup");
    expect(page()).toContain("app ghaar-x");
    await H.click('[data-action="app-pick"]');
    expect(H.q('[data-form="pick"]')).toBeTruthy();
    // targets added → step 4 offers verify per target
    setupState = { ...setupState, targets: 2 };
    (H.app as any).data.picker = null;
    await H.app.show("setup");
    expect(page()).toContain("2 target(s)");
    await H.click('[data-action="target-verify"][data-id="1"]');
    expect(H.q("[data-verify]")).toBeTruthy();
    H.intervals[0]!(); // verify polling also runs on the setup tab
    await settle();
    expect(H.calls.filter((x) => x.path.startsWith("/api/targets/1/verify")).length).toBeGreaterThanOrEqual(2);
    // banner on other tabs while incomplete
    await H.click('[data-tab="jobs"]');
    expect(H.q("[data-setup-banner]")).toBeTruthy();
    await H.click('[data-setup-banner] [data-tab="setup"]');
    expect(H.app.tab).toBe("setup");
    // skip
    await H.click('[data-action="setup-dismiss"]');
    expect(H.app.tab).toBe("dashboard");
    expect(H.q("[data-setup-banner]")).toBeNull();
    // complete state text; loading state
    expect(renderSetup({ github: true, targets: 1, verified: true, dismissed: false }, null, [], [], null, null)).toContain("setup complete");
    expect(renderSetup(null, null, [], [], null, null)).toContain("loading");
    expect(setupIncomplete(null)).toBe(false);
  });

  test("boot goes to the dashboard when setup is done, dismissed or unavailable", async () => {
    H.authed().on("GET /api/setup", () => ({ status: 500, body: {} }));
    await H.app.boot();
    expect(H.app.tab).toBe("dashboard");
  });  test("settings: doctor runs checks and shows status, detail and fix (#3)", async () => {
    H.authed().on("GET /api/doctor", [
      { name: "docker daemon", status: "ok", detail: "Docker 27" },
      { name: "clock", status: "warn", detail: "60s off", fix: "enable NTP" },
      { name: "tmp mount", status: "fail", detail: "missing", fix: "mount it" },
    ]);
    await H.app.boot();
    await H.click('[data-tab="settings"]');
    expect(H.q('[data-action="doctor"]').textContent).toBe("run checks");
    await H.click('[data-action="doctor"]');
    const html = H.q("main")!.innerHTML;
    expect(html).toContain('<span class="ok">✔</span> docker daemon');
    expect(html).toContain('<span class="warn">!</span> clock');
    expect(html).toContain('<span class="err">✖</span> tmp mount');
    expect(html).toContain("enable NTP");
    expect(H.q('[data-action="doctor"]').textContent).toBe("run again");
    expect(renderDoctor([{ name: "x", status: "other", detail: "d" }])).toContain("<td> x</td>");
  });  test("settings: config as code dry run and import (#49)", async () => {
    H.authed()
      .on("POST /api/config/import", (body: string) => (body === "bad" ? { status: 400, body: { error: "not valid YAML/JSON" } } : { body: { dryRun: false, changes: [] } }))
      .on("POST /api/config/import?dryRun=1", { dryRun: true, changes: [{ kind: "target", name: "o/<r>", action: "create" }, { kind: "setting", name: "pollInterval", action: "update" }] });
    await H.app.boot();
    await H.click('[data-tab="settings"]');
    expect(H.q('a[href="/api/config/export"]')).not.toBeNull();
    (H.q("[data-config-yaml]") as unknown as HTMLTextAreaElement).value = "version: 1";
    await H.click('[data-action="config-dry"]');
    expect(H.calls.find((c) => c.path.startsWith("/api/config/import"))).toEqual({ method: "POST", path: "/api/config/import?dryRun=1", body: "version: 1" });
    expect(H.q("[data-config-result]").textContent).toBe("would change: create target o/<r> · update setting pollInterval");
    expect((H.q("[data-config-yaml]") as unknown as HTMLTextAreaElement).value).toBe("version: 1"); // kept across renders
    await H.submit('[data-form="config-import"]');
    expect(H.q("[data-config-result]").textContent).toBe("no changes");
    (H.q("[data-config-yaml]") as unknown as HTMLTextAreaElement).value = "bad";
    await H.submit('[data-form="config-import"]');
    expect(H.app.flash).toBe("not valid YAML/JSON");
    expect(renderConfigIO({ dryRun: false, changes: [{ kind: "profile", name: "gpu", action: "update" }] })).toContain('class="ok">applied: update profile');
    expect(renderConfigIO(null)).not.toContain("data-config-result");
  });

  test("nodes: add shows the join command once; edit, rotate, remove (#15)", async () => {
    const box = { id: 3, name: "gpu-box", online: true, enabled: true, joinPending: false, labels: ["gpu"], maxRunners: 2, runners: 1, version: "1.0.0", lastSeenAt: Date.now() - 3000, inventory: { arch: "arm64", cpus: 16, memBytes: 64 * 1024 ** 3, diskFreeBytes: 500 * 1024 ** 3 } };
    let nodes: any[] = [box];
    const puts: any[] = [];
    H.authed()
      .on("GET /api/nodes", () => ({ body: { local: { max: 4, labels: ["x64"], runners: 2 }, nodes } }))
      .on("POST /api/nodes", (b: any) => {
        nodes = [...nodes, { id: 4, name: b.name, online: false, enabled: true, joinPending: true, labels: [], maxRunners: b.maxRunners, runners: 0, version: null, lastSeenAt: null, inventory: null }];
        return { status: 201, body: { joinToken: "ghaarjoin_x", joinCommand: "docker run … ghaar agent --join https://ci --token ghaarjoin_x" } };
      })
      .on("PUT /api/nodes/3", (b: any) => (puts.push(b), { body: { ...box, ...b } }))
      .on("POST /api/nodes/3/rejoin", { joinToken: "ghaarjoin_y", joinCommand: "… --token ghaarjoin_y" })
      .on("DELETE /api/nodes/3", () => ((nodes = nodes.slice(1)), { body: { ok: true } }));
    await H.app.boot();
    await H.click('[data-tab="nodes"]');
    const html = H.q("main").innerHTML;
    expect(html).toContain("2/4 runners");
    expect(html).toContain("arm64 · 16 CPU · 64.0 GB · 500.0 GB free");
    expect(html).toContain('<span class="ok dot">online</span>');
    expect(html).toContain("3s ago");
    // add
    (H.q('[data-form="node"] input[name="name"]') as unknown as HTMLInputElement).value = "arm-box";
    await H.submit('[data-form="node"]');
    expect(H.calls.find((c) => c.method === "POST" && c.path === "/api/nodes")!.body).toEqual({ name: "arm-box", labels: "", maxRunners: 2 });
    expect(H.q("[data-join]").textContent).toContain("ghaarjoin_x");
    expect(H.q("main").innerHTML).toContain("waiting to join");
    await H.click('[data-join] [data-action="node-cancel"]');
    expect(H.q("[data-join]")).toBeNull();
    // edit
    await H.click('[data-action="node-edit"][data-id="3"]');
    expect(H.q("main").innerHTML).toContain("edit node: gpu-box");
    (H.q('[data-form="node"] input[name="maxRunners"]') as unknown as HTMLInputElement).value = "5";
    await H.submit('[data-form="node"]');
    expect(puts).toEqual([{ labels: "gpu", maxRunners: 5, enabled: true, standby: "", gpuLabels: true }]);
    expect(H.app.flash).toBe("Node saved.");
    await H.click('[data-action="node-edit"][data-id="3"]');
    await H.click('[data-action="node-cancel"]');
    expect(H.app.editingNode).toBeNull();
    // rotate and remove ask first
    H.confirmAnswer = false;
    await H.click('[data-action="node-rejoin"][data-id="3"]');
    await H.click('[data-action="node-delete"][data-id="3"]');
    expect(H.last("/api/nodes/3/rejoin")).toBeUndefined();
    H.confirmAnswer = true;
    await H.click('[data-action="node-rejoin"][data-id="3"]');
    expect(H.q("[data-join]").textContent).toContain("ghaarjoin_y");
    await H.click('[data-action="node-delete"][data-id="3"]');
    expect(H.app.flash).toBe("Node removed.");
    // states
    const st = (n: any) => renderNodes({ local: { max: 1, labels: ["x64"], runners: 0 }, nodes: [{ ...box, ...n }] }, null, null, NOW);
    expect(st({ online: false, enabled: false })).toContain("disabled");
    expect(st({ online: false })).toContain('class="err dot">offline');
    expect(st({ online: false, inventory: null, version: null, labels: [] })).toContain("<td>" + '<span class="dim">—</span>');
    expect(renderNodes({ local: { max: 1, labels: ["x64"], runners: 0 }, nodes: [] }, null, null, NOW)).toContain("no remote nodes yet");
    expect(renderNodes({ local: { max: 1, labels: ["x64"], runners: 0 }, nodes: [] }, { ...box, enabled: false }, null, NOW)).toContain('name="enabled" >');
    // the dashboard tags remote runners with their node
    expect(renderDashboard(status({ runners: [{ name: "ghaar-r", kind: "active", node: "gpu-box", profile: "u", startedAt: NOW }] }), [], null, NOW)).toContain('<span class="tag">@gpu-box</span>');
  });

  test("settings: API tokens are created (shown once) and revoked (#48)", async () => {
    let tokens: { id: number; name: string; createdAt: number; lastUsedAt: number | null }[] = [{ id: 1, name: "ci", createdAt: NOW, lastUsedAt: null }];
    H.authed()
      .on("GET /api/tokens", () => ({ body: tokens }))
      .on("POST /api/tokens", (b: { name: string }) => {
        tokens = [...tokens, { id: 2, name: b.name, createdAt: NOW, lastUsedAt: NOW }];
        return { status: 201, body: { id: 2, name: b.name, token: "ghaar_abc" } };
      })
      .on("DELETE /api/tokens/1", () => ((tokens = tokens.slice(1)), { body: { ok: true } }));
    await H.app.boot();
    await H.click('[data-tab="settings"]');
    expect(H.q("main").innerHTML).toContain(">never<");
    (H.q('[data-form="token"] input[name="name"]') as unknown as HTMLInputElement).value = "laptop";
    await H.submit('[data-form="token"]');
    expect(H.q("[data-new-token]").textContent).toContain("ghaar_abc");
    expect(H.q("[data-new-token]").textContent).toContain("GHAAR_TOKEN=ghaar_abc ghaar status");
    H.confirmAnswer = false;
    await H.click('[data-action="token-revoke"][data-id="1"]');
    expect(H.last("/api/tokens/1")).toBeUndefined();
    H.confirmAnswer = true;
    await H.click('[data-action="token-revoke"][data-id="1"]');
    expect(H.app.flash).toBe("Token revoked.");
    expect(H.q("[data-new-token]")).toBeNull();
    expect(renderTokens([], null)).toContain("no tokens");
  });

  test("settings: audit log shows entries and offers a JSON export (#23)", async () => {
    H.authed().on("GET /api/audit", [
      { id: 2, at: NOW, actor: "admin", action: "PUT /api/settings", status: 200, ip: "10.0.0.2", detail: '{"pollInterval":5}' },
      { id: 1, at: NOW, actor: "admin", action: "login", status: 401, ip: "10.0.0.9", detail: "" },
    ]);
    await H.app.boot();
    await H.click('[data-tab="settings"]');
    expect(H.q('[data-action="audit"]').textContent).toBe("show");
    await H.click('[data-action="audit"]');
    const html = H.q("main")!.innerHTML;
    expect(html).toContain("PUT /api/settings");
    expect(html).toContain('class="err">401');
    expect(html).toContain('href="/api/audit?limit=5000"');
    expect(renderAudit([])).toContain("nothing recorded yet");
  });  test("unknown action and unknown form are ignored", async () => {
    H.authed();
    await H.app.boot();
    const b = doc.createElement("button");
    b.dataset.action = "nope";
    H.root.appendChild(b);
    const n = H.calls.length;
    await H.app.onClick({ target: b } as any);
    const f = doc.createElement("form");
    f.dataset.form = "nope";
    await H.app.onSubmit({ target: f, preventDefault() {} } as any);
    expect(H.calls.length).toBe(n);
  });
});

describe("autoStart", () => {
  test("returns null without #app or in test mode, else boots an App", async () => {
    expect(autoStart({})).toBeNull();
    const d = new Window().document;
    d.body.innerHTML = '<div id="app"></div>';
    expect(autoStart({ document: d, __GHAAR_TEST__: true })).toBeNull();
    const fn = function (this: unknown) {
      return 1;
    };
    const w: any = {
      document: d,
      fetch: async () => new Response(JSON.stringify({ authenticated: false, setupRequired: true })),
      EventSource: class {},
      setInterval: fn,
      clearInterval: fn,
      confirm: () => true,
    };
    const app = autoStart(w);
    expect(app).toBeInstanceOf(App);
    await settle();
    expect(d.getElementById("app")!.innerHTML).toContain("setup");
  });
});

describe("browser autofill", () => {
  test("secret fields are CSS-masked text inputs, so Chrome can't autofill the saved admin password into them", () => {
    for (const html of [renderTargets([], profiles, [], null, ""), renderSettings(settings)]) {
      expect(html).not.toContain('type="password"');
      expect(html).toContain('class="secret" autocomplete="off"');
    }
  });
});

describe("mobile layout (#50)", () => {
  // Checked at 375px in headless Chrome (no page-level horizontal scroll, buttons >= 32px tall); these rules are what make it work.
  test("index.html keeps the phone rules", async () => {
    const css = await Bun.file(new URL("../ui/index.html", import.meta.url)).text();
    expect(css).toContain('name="viewport" content="width=device-width, initial-scale=1"');
    expect(css).toContain(".split { grid-template-columns: minmax(0, 1fr); }"); // a plain 1fr lets wide tables/logs push the page past the screen
    const phone = css.slice(css.indexOf("@media (max-width: 600px)"));
    expect(phone).toContain(".btn { min-height: 36px;");
    expect(phone).toContain(".form { grid-template-columns: minmax(0, 1fr); }");
  });
});

describe("debug terminal UI (#20)", () => {
  test("kept containers list, terminal open/type/close, release; status polls pause while typing", async () => {
    const H = new Harness();
    const sess = { id: "ab12", container: "ghaar-dbg-ab12", target: "o/<r>", jobName: "build", createdAt: NOW, expiresAt: Date.now() + 9.5 * 60_000 };
    H.authed().on("GET /api/status", status({ debug: [sess] })).on("POST /api/debug/ab12/release", { ok: true });
    await H.app.boot();
    expect(H.q("[data-debug]").textContent).toContain("ghaar-dbg-ab12");
    expect(H.q("[data-debug]").innerHTML).toContain("o/&lt;r&gt;");
    expect(H.q("[data-debug]").textContent).toContain("10 min left");
    // open: connects to this page's origin, output appends in place
    await H.click('[data-action="debug-term"][data-session="ab12"]');
    const ws = H.ws[0];
    expect(ws.url).toBe("ws://ghaar.test/api/debug/ab12/terminal");
    ws.onmessage({ data: "$ " });
    expect(H.q("[data-term-out]").textContent).toBe("$ ");
    // typed before the socket opened: queued, then flushed on open; afterwards sent directly; input cleared
    (H.q('[data-form="term"] input') as HTMLInputElement).value = "pwd";
    await H.submit('[data-form="term"]');
    expect(ws.sent).toEqual([]);
    ws.onopen();
    expect(ws.sent).toEqual(["pwd"]);
    (H.q('[data-form="term"] input') as HTMLInputElement).value = "ls /";
    await H.submit('[data-form="term"]');
    expect(ws.sent).toEqual(["pwd", "ls /"]);
    expect((H.q('[data-form="term"] input') as HTMLInputElement).value).toBe("");
    // a status poll does not re-render (and wipe) the open terminal
    const before = H.calls.length;
    await H.app.refreshStatus();
    expect(H.calls.length).toBe(before);
    // server closes → note appended and re-rendered
    ws.onclose();
    expect(H.q("[data-term-out]").textContent).toContain("[session closed]");
    // output after the panel is gone is kept but not rendered
    H.root.innerHTML = "";
    ws.onmessage({ data: "late" });
    expect(H.app.term!.out).toContain("late");
    H.app.render();
    // close button
    await H.click('[data-action="debug-term-close"]');
    expect(ws.closed).toBe(true);
    expect(H.app.term).toBeNull();
    expect(H.q("[data-term-out]")).toBeNull();
    // reopen, then release (confirm) closes the terminal too; a declined confirm does nothing
    await H.click('[data-action="debug-term"]');
    H.confirmAnswer = false;
    await H.click('[data-action="debug-release"]');
    expect(H.last("/api/debug/ab12/release")).toBeUndefined();
    H.confirmAnswer = true;
    await H.click('[data-action="debug-release"]');
    expect(H.ws[1].closed).toBe(true);
    expect(H.last("/api/debug/ab12/release")).toBeTruthy();
    // a stale socket closing later doesn't touch the UI; logout closes any open terminal
    H.ws[1].onclose();
    await H.click('[data-action="debug-term"]');
    H.app.teardown();
    expect(H.ws[2].closed).toBe(true);
    // no sessions, no terminal → nothing rendered
    expect(renderDebug([], null, NOW)).toBe("");
  });
});

describe("users and roles UI (#24)", () => {
  test("login: GitHub button when offered; bounce-back messages; header shows user + role; client secret form", async () => {
    expect(renderAuth(false, "", true)).toContain('href="/api/auth/github"');
    expect(renderAuth(true, "", true)).not.toContain("/api/auth/github"); // first boot: password only
    expect(renderAuth(false)).not.toContain("/api/auth/github");
    expect(loginError("#login:denied")).toContain("GITHUB_ROLE_MAP");
    expect(loginError("#login:error")).toContain("try again");
    expect(loginError("#targets")).toBe("");
    // unauthenticated boot after a denied sign-in shows the reason and the button
    const H = new Harness("#login:denied");
    H.on("GET /api/auth/state", { authenticated: false, setupRequired: false, githubLogin: true });
    await H.app.boot();
    expect(H.q("[data-error]").textContent).toContain("no role here");
    expect(H.q("[data-github-login]")).toBeTruthy();
    // signed in as a GitHub operator: header shows it
    const S = new Harness();
    S.authed().on("GET /api/auth/state", { authenticated: true, setupRequired: false, user: { name: "github:<carol>", role: "operator" } });
    await S.app.boot();
    expect(S.q("[data-user]").innerHTML).toBe("github:&lt;carol&gt; · operator");
    // client secret form on the GitHub App panel
    const app = { configured: true, slug: "s", htmlUrl: "https://gh/apps/s", installUrl: "u", settingsUrl: "https://gh/settings/apps/s", installations: [], webhook: null };
    expect(renderGitHubApp({ ...app, oauthSecretSet: false })).toContain("needs the app's client secret");
    const set = renderGitHubApp({ ...app, oauthSecretSet: true });
    expect(set).toContain("client secret set");
    expect(set).toContain('data-action="oauth-secret-clear"');
    expect(set).toContain('class="secret"');
    expect(renderGitHubApp({ ...app, settingsUrl: undefined })).toContain('href="https://gh/apps/s"');
  });

  test("client secret save / clear", async () => {
    const H = new Harness();
    H.authed()
      .on("GET /api/targets", [])
      .on("GET /api/credentials", [])
      .on("GET /api/github-app", { configured: true, slug: "s", htmlUrl: "h", installUrl: "u", settingsUrl: "s", installations: [], webhook: null, oauthSecretSet: true })
      .on("PUT /api/github-app/oauth-secret", { ok: true });
    await H.app.boot();
    await H.click('[data-tab="targets"]');
    await H.submit('[data-form="oauth-secret"]'); // blank: nothing sent
    expect(H.last("/api/github-app/oauth-secret")).toBeUndefined();
    (H.q('[data-form="oauth-secret"] input[name="secret"]') as HTMLInputElement).value = "s".repeat(40);
    await H.submit('[data-form="oauth-secret"]');
    expect(H.last("/api/github-app/oauth-secret")!.body).toEqual({ secret: "s".repeat(40) });
    H.confirmAnswer = false;
    await H.click('[data-action="oauth-secret-clear"]');
    expect(H.calls.filter((c) => c.path === "/api/github-app/oauth-secret")).toHaveLength(1);
    H.confirmAnswer = true;
    await H.click('[data-action="oauth-secret-clear"]');
    expect(H.last("/api/github-app/oauth-secret")!.body).toEqual({});
  });
});

describe("disk guard on the dashboard (#60)", () => {
  test("free % in the capacity bar; paused banner", () => {
    const ok = renderDashboard(status({ disk: { freePct: 42.5, path: "/data", paused: false, lastPrune: null } }), [], null, NOW);
    expect(ok).toContain('data-disk title="/data">disk 42.5% free');
    expect(ok).not.toContain("data-disk-paused");
    const full = renderDashboard(status({ disk: { freePct: 2.1, path: "/data", paused: true, lastPrune: null } }), [], null, NOW);
    expect(full).toContain('<span class="err" data-disk');
    expect(full).toContain("disk almost full (2.1% free on /data): not starting new runners");
    expect(renderDashboard(status({ disk: null }), [], null, NOW)).not.toContain("data-disk");
  });
});

describe("egress UI (#61)", () => {
  test("domains with new flag and the allowlist; nothing when empty; profile checkbox", () => {
    expect(renderEgress(null, NOW)).toBe("");
    expect(renderEgress({ domains: [], allowlist: [] }, NOW)).toBe("");
    const html = renderEgress({ domains: [{ repo: "o/r", domain: "x.ru", count: 3, firstSeen: NOW - 3600_000, lastSeen: NOW, jobs: ["build"] }, { repo: "o/r", domain: "github.com", count: 9, firstSeen: NOW - 9 * 86_400_000, lastSeen: NOW, jobs: [] }], allowlist: ["<github.com>", "x.ru"] }, NOW);
    expect(html).toContain('x.ru <span class="tag warn">new</span>');
    expect(html).not.toContain('github.com <span class="tag warn">new');
    expect(html).toContain("generated allowlist (2)");
    expect(html).toContain("&lt;github.com&gt;\nx.ru");
    expect(renderProfiles([], { id: 1, name: "p", labels: [], limits: {}, egressAudit: true })).toContain('name="egressAudit" checked');
  });
});

describe("cleanup check in history (#62)", () => {
  test("tag only when something was left behind or a commit was refused", () => {
    expect(cleanupTag(null)).toBe("");
    expect(cleanupTag({ ok: true, leftover: { containers: 0, networks: 0, volumes: 0, dirs: 0 } })).toBe("");
    const t = cleanupTag({ ok: false, leftover: { containers: 1, networks: 0, volumes: 2, dirs: 0 }, commitRefused: ["/root/.npmrc"] });
    expect(t).toContain('data-cleanup title="left behind: 1 containers, 2 volumes (removed); cache not saved: /root/.npmrc"');
    expect(cleanupTag({ ok: true, commitRefused: ["/x/.jit"] })).toContain("cache not saved: /x/.jit");
    expect(renderJobs([{ id: 1, target: "o/r", jobName: "b", profile: "u", durationSec: 1, status: "succeeded", finishedAt: NOW, cleanup: { ok: false, leftover: { containers: 1 } } }], null)).toContain("data-cleanup");
  });
});

describe("workflow risk UI (#63)", () => {
  const scan = { at: NOW, repos: 1, error: null, findings: [
    { repo: "o/r", file: ".github/workflows/x.yml", line: 7, rule: "script-injection", severity: "high", message: "<expr> in run", fix: "use env" },
    { repo: "o/r", file: ".github/workflows/x.yml", line: 1, rule: "permissions", severity: "low", message: "no permissions", fix: "add" },
  ] };
  test("summary tag, findings with file:line and fix", () => {
    expect(scanTag(null)).toContain("not scanned yet");
    expect(scanTag({ error: "GitHub 500", findings: [] })).toContain('title="GitHub 500">· scan failed');
    expect(scanTag({ error: null, findings: [] })).toContain("workflows ok");
    expect(scanTag(scan)).toContain('<span class="err">1 high</span> · <span class="dim">1 low</span>');
    const html = renderScan("o/r", scan);
    expect(html).toContain("o/r .github/workflows/x.yml:7");
    expect(html).toContain("&lt;expr&gt; in run<div class=\"dim\">fix: use env</div>");
    expect(renderScan("o/r", null)).toBe("");
    expect(renderScanFor([{ id: 1, name: "o/r", scan }], 1)).toContain("data-scan-findings");
    expect(renderScanFor([{ id: 1, name: "o/r" }], 1)).toBe("");
    expect(renderScanFor([], null)).toBe("");
  });

  test("scan button, open/close findings", async () => {
    const H = new Harness();
    const targets = [{ id: 1, kind: "repo", name: "o/r", profileId: 1, credentialId: null, maxConcurrency: 2, minWarm: 0, enabled: true, labelAliases: [], scan }];
    H.authed().on("GET /api/targets", targets).on("GET /api/credentials", []).on("GET /api/github-app", { configured: false, suggestedBaseUrl: "x" }).on("POST /api/targets/1/scan", scan);
    await H.app.boot();
    await H.click('[data-tab="targets"]');
    await H.click('[data-action="scan-open"]');
    expect(H.q("[data-scan-findings]").textContent).toContain(".github/workflows/x.yml:7");
    await H.click('[data-action="scan-close"]');
    expect(H.q("[data-scan-findings]")).toBeNull();
    await H.click('[data-action="target-scan"]');
    expect(H.last("/api/targets/1/scan")).toBeTruthy();
    expect(H.app.flash).toBe("Workflow scan finished.");
    expect(H.q("[data-scan-findings]")).toBeTruthy(); // opens what was just scanned
  });
});

test("target form explains max concurrency without the old GLOBAL_MAX_RUNNERS cap (#73)", () => {
  const html = renderTargets([], [], [], null, "");
  expect(html).toContain("each node's max runners still apply");
  expect(html).not.toContain("bounded by GLOBAL_MAX_RUNNERS");
});

describe("credential quota (#68)", () => {
  test("remaining/limit, reset, back-off and projected exhaustion", () => {
    const now = Date.parse("2026-12-21T10:00:00Z");
    expect(quotaText(undefined, now)).toContain("not used yet");
    expect(quotaText({ remaining: null }, now)).toContain("not used yet");
    const ok = quotaText({ remaining: 4210, limit: 5000, resetAt: Date.parse("2026-12-21T11:00:00Z"), blockedUntil: null, exhaustAt: null }, now);
    expect(ok).toBe('<span class="ok">4210 / 5000 left</span> · <span class="dim">resets 11:00 UTC</span>');
    const low = quotaText({ remaining: 200, limit: 5000, resetAt: null, blockedUntil: Date.parse("2026-12-21T10:05:00Z"), exhaustAt: Date.parse("2026-12-21T10:20:00Z") }, now);
    expect(low).toContain('<span class="err">200 / 5000 left</span>');
    expect(low).toContain("rate-limited until 10:05");
    expect(low).toContain("runs out ~10:20 at this pace");
    expect(quotaText({ remaining: 800, limit: 5000, blockedUntil: now - 1 }, now)).toBe('<span class="warn">800 / 5000 left</span>');
    expect(quotaText({ remaining: 3, limit: 0 }, now)).toContain('class="ok"');
    expect(renderTargets([], [], [{ id: 1, name: "bot", kind: "pat" }], null, "", null, null, null, [{ credentialId: 1, remaining: 10, limit: 60 }])).toContain('data-quota="1"><span class="warn">10 / 60 left');
  });
});

test("targets tab keeps the last status when /api/status fails (#68)", async () => {
  const H = new Harness();
  H.authed().on("GET /api/targets", []).on("GET /api/credentials", [{ id: 1, name: "bot", kind: "pat" }]).on("GET /api/github-app", { configured: false, suggestedBaseUrl: "x" });
  await H.app.boot();
  H.on("GET /api/status", () => ({ status: 500, body: { error: "down" } }));
  await H.click('[data-tab="targets"]');
  expect(H.q('[data-quota="1"]').textContent).toContain("not used yet");
});

test("nodes show detected GPUs; edit form has the gpu-label opt-out (#72)", () => {
  expect(gpuText(undefined)).toBe("");
  expect(gpuText([{ vendor: "amd", name: "AMD <GPU>", memBytes: 16 * 1024 ** 3 }, { vendor: "nvidia", name: "T4" }])).toBe(' · <span data-gpus>GPU: AMD &lt;GPU&gt; 16.0 GB, T4</span>');
  const base = { id: 3, name: "box", labels: [], maxRunners: 2, runners: 0, online: true, enabled: true, inventory: { arch: "x64", cpus: 8, memBytes: 1, diskFreeBytes: 1, gpus: [{ vendor: "amd", name: "RX" }] }, version: null, lastSeenAt: null, standby: {} };
  const data = { local: { max: 4, labels: ["x64"], runners: 0 }, nodes: [base] };
  expect(renderNodes(data, null, null, NOW)).toContain("GPU: RX");
  expect(renderNodes(data, base, null, NOW)).toContain('name="gpuLabels" checked');
  expect(renderNodes(data, { ...base, gpuLabels: false }, null, NOW)).toContain('name="gpuLabels" >');
});
