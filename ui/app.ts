import { classifyLine, escapeHtml as h, formatBytes, formatDuration, hideBanner } from "../src/shared.ts";

type Json = any;
export type Tab = "dashboard" | "profiles" | "targets" | "jobs" | "cache" | "settings";
const TABS: [Tab, string][] = [
  ["dashboard", "Dashboard"],
  ["profiles", "Runner Profiles"],
  ["targets", "Repos & Orgs"],
  ["jobs", "Job History"],
  ["cache", "Cache"],
  ["settings", "Settings"],
];

export interface AppDeps {
  fetch: typeof fetch;
  EventSource: { new (url: string): EventSource };
  setInterval: typeof setInterval;
  clearInterval: typeof clearInterval;
  confirm: (msg: string) => boolean;
}

export interface LogEntry {
  seq: number;
  ts: number;
  runner: string;
  line: string;
}

const btn = "px-3 py-1.5 rounded-md text-sm font-medium transition";
const btnPrimary = `${btn} bg-indigo-600 hover:bg-indigo-500 text-white`;
const btnGhost = `${btn} bg-slate-800 hover:bg-slate-700 text-slate-200`;
const btnDanger = `${btn} bg-red-700 hover:bg-red-600 text-white`;
const input = "w-full rounded-md bg-slate-900 border border-slate-700 px-3 py-1.5 text-sm focus:outline-none focus:border-indigo-500";
const card = "rounded-xl border border-slate-800 bg-slate-900/60 p-4";

function field(label: string, html: string, hint = ""): string {
  return `<label class="block space-y-1"><span class="text-xs uppercase tracking-wide text-slate-400">${label}</span>${html}${hint ? `<span class="text-xs text-slate-500">${hint}</span>` : ""}</label>`;
}

export function ago(ts: number | null, now: number): string {
  if (!ts) return "never";
  return `${formatDuration(Math.max(0, Math.round((now - ts) / 1000)))} ago`;
}

export function renderLogLines(lines: LogEntry[], filter: string | null): string {
  const visible = hideBanner(lines).filter((l) => !filter || l.runner === filter);
  if (!visible.length) return `<div class="text-slate-500">No log output yet.</div>`;
  return visible
    .map(
      (l) =>
        `<div class="log-${classifyLine(l.line)} whitespace-pre-wrap"><span class="text-slate-600">${new Date(l.ts).toLocaleTimeString()} ${h(l.runner)}</span> ${h(l.line)}</div>`,
    )
    .join("");
}

export function renderAuth(setup: boolean, error = ""): string {
  return `<div class="min-h-screen flex items-center justify-center p-4">
    <form data-form="${setup ? "setup" : "login"}" class="${card} w-full max-w-sm space-y-4">
      <h1 class="text-xl font-semibold">${setup ? "Create admin password" : "Sign in"}</h1>
      <p class="text-sm text-slate-400">${setup ? "First boot: choose a password (min 8 chars) for the web UI." : "GH Scaleable Runner"}</p>
      ${field("Password", `<input name="password" type="password" required minlength="${setup ? 8 : 1}" class="${input}" autofocus>`)}
      ${error ? `<p class="text-sm text-red-400" data-error>${h(error)}</p>` : ""}
      <button class="${btnPrimary} w-full">${setup ? "Save & continue" : "Sign in"}</button>
    </form></div>`;
}

export function renderShell(tab: Tab, body: string, flash: string): string {
  return `<div class="max-w-7xl mx-auto p-4 space-y-4">
    <header class="flex flex-wrap items-center gap-3 justify-between">
      <h1 class="text-lg font-semibold">⚡ GH Scaleable Runner</h1>
      <nav class="flex flex-wrap gap-1">${TABS.map(
        ([id, label]) => `<button data-action="tab" data-tab="${id}" class="${btn} ${id === tab ? "bg-indigo-600 text-white" : "text-slate-300 hover:bg-slate-800"}">${label}</button>`,
      ).join("")}
      <button data-action="logout" class="${btnGhost}">Logout</button></nav>
    </header>
    ${flash ? `<div class="rounded-md bg-slate-800 px-3 py-2 text-sm" data-flash>${h(flash)}</div>` : ""}
    <main>${body}</main></div>`;
}

export function renderDashboard(s: Json, logs: LogEntry[], filter: string | null, now: number): string {
  const c = s.capacity;
  const pct = (n: number) => `${Math.min(100, (n / c.max) * 100)}%`;
  const rate = s.watcher.rate;
  const runners = s.runners as Json[];
  return `<div class="grid gap-4 md:grid-cols-4">
    <div class="${card} md:col-span-2 space-y-2">
      <div class="flex justify-between text-sm"><span>Capacity</span><span data-capacity>${c.active} active + ${c.standby} standby / ${c.max}</span></div>
      <div class="h-3 rounded-full bg-slate-800 overflow-hidden flex">
        <div class="bg-indigo-500" style="width:${pct(c.active)}"></div><div class="bg-emerald-500" style="width:${pct(c.standby)}"></div>
      </div>
      <div class="text-xs text-slate-400">Warm standby: ${c.standby} idle${s.draining ? ' · <span class="text-amber-400">draining</span>' : ""}</div>
    </div>
    <div class="${card} text-sm space-y-1">
      <div>Watcher: <span class="${s.watcher.running && !s.draining ? "text-emerald-400" : "text-amber-400"}">${s.watcher.running && !s.draining ? "polling" : "paused"}</span></div>
      <div class="text-slate-400">Last poll ${ago(s.watcher.lastPollAt, now)}</div>
      ${s.watcher.lastError ? `<div class="text-red-400 text-xs">${h(s.watcher.lastError)}</div>` : ""}
    </div>
    <div class="${card} text-sm space-y-1">
      <div>GitHub API</div>
      <div class="text-slate-400" data-rate>${rate.remaining === null ? "unknown" : `${rate.remaining} / ${rate.limit} remaining`}</div>
    </div></div>
  <div class="flex flex-wrap gap-2 my-4">
    ${s.draining ? `<button data-action="resume" class="${btnPrimary}">Resume</button>` : `<button data-action="drain" class="${btnGhost}">Graceful Drain</button>`}
    <button data-action="kill-all" class="${btnDanger}">Force Kill All</button>
    <button data-action="spawn" class="${btnGhost}">Manual Spawn</button>
  </div>
  ${s.lastError ? `<div class="text-xs text-red-400 mb-2">${h(s.lastError)}</div>` : ""}
  <div class="grid gap-4 lg:grid-cols-3">
    <div class="${card} space-y-2">
      <h2 class="font-semibold">Runners</h2>
      <button data-action="filter" data-runner="" class="block w-full text-left text-sm ${filter ? "text-slate-400" : "text-indigo-400"}">All (combined stream)</button>
      ${
        runners.length
          ? runners
              .map(
                (r) => `<button data-action="filter" data-runner="${h(r.name)}" class="block w-full text-left rounded-md p-2 hover:bg-slate-800 ${filter === r.name ? "bg-slate-800" : ""}">
          <div class="flex justify-between text-sm"><span class="font-mono">${h(r.name)}</span><span class="${r.kind === "active" ? "text-indigo-400" : "text-emerald-400"}">${r.kind}</span></div>
          <div class="text-xs text-slate-400">${h(r.profile)}${r.target ? ` · ${h(r.target)}` : ""}${r.jobName ? ` · ${h(r.jobName)}` : ""} · ${ago(r.assignedAt ?? r.startedAt, now)}</div></button>`,
              )
              .join("")
          : `<div class="text-sm text-slate-500">No runners.</div>`
      }
    </div>
    <div class="${card} lg:col-span-2"><h2 class="font-semibold mb-2">Live logs${filter ? `: ${h(filter)}` : ""}</h2>
      <div data-logs class="font-mono text-xs h-[28rem] overflow-y-auto bg-black/40 rounded-md p-2">${renderLogLines(logs, filter)}</div></div>
  </div>`;
}

export function renderProfiles(profiles: Json[], editing: Json | null): string {
  const p = editing ?? {};
  const form = `<form data-form="profile" data-id="${p.id ?? ""}" class="${card} grid gap-3 md:grid-cols-2">
    <h2 class="font-semibold md:col-span-2">${p.id ? `Edit ${h(p.name)}` : "New specialized profile"}</h2>
    ${field("Name", `<input name="name" required value="${h(p.name ?? "")}" class="${input}" ${p.isUniversal ? "readonly" : ""}>`)}
    ${field("Docker image", `<input name="image" value="${h(p.image ?? "")}" placeholder="catthehacker/ubuntu:full-latest" class="${input}">`, "Blank inherits the default image.")}
    ${field("Extra labels", `<input name="labels" value="${h((p.labels ?? []).join(", "))}" placeholder="gpu, php" class="${input}">`, "Appended to self-hosted-autoscale.")}
    ${field("RUNNER_ENTRYPOINT", `<input name="entrypoint" value="${h(p.entrypoint ?? "")}" class="${input}">`, "Optional command run before the runner starts.")}
    ${field("Extra docker flags", `<input name="extraFlags" value="${h(p.extraFlags ?? "")}" placeholder="--memory 8g -v /srv/x:/x" class="${input}">`)}
    ${field("MIN_STANDBY_RUNNERS", `<input name="minStandby" type="number" min="0" value="${p.minStandby ?? 0}" class="${input}">`)}
    ${field("MAX_JOB_MINUTES", `<input name="maxJobMinutes" type="number" min="1" value="${p.maxJobMinutes ?? 60}" class="${input}">`)}
    <label class="flex items-center gap-2 text-sm"><input type="checkbox" name="autoCommitCache" ${p.autoCommitCache === false ? "" : "checked"}> AUTO_COMMIT_CACHE</label>
    <div class="md:col-span-2 flex gap-2"><button class="${btnPrimary}">Save</button>${p.id ? `<button type="button" data-action="profile-cancel" class="${btnGhost}">Cancel</button>` : ""}</div>
  </form>`;
  const rows = profiles
    .map(
      (x) => `<tr class="border-t border-slate-800"><td class="py-2">${h(x.name)}${x.isUniversal ? ' <span class="text-xs text-emerald-400">default</span>' : ""}</td>
      <td class="font-mono text-xs">${h(x.image || "(default)")}</td><td class="text-xs">${h(["self-hosted-autoscale", ...x.labels].join(", "))}</td>
      <td>${x.minStandby}</td><td>${x.maxJobMinutes}m</td><td>${x.autoCommitCache ? "on" : "off"}</td>
      <td class="text-right space-x-1"><button data-action="profile-edit" data-id="${x.id}" class="${btnGhost}">Edit</button>${x.isUniversal ? "" : `<button data-action="profile-delete" data-id="${x.id}" class="${btnDanger}">Delete</button>`}</td></tr>`,
    )
    .join("");
  return `<div class="space-y-4"><div class="${card} overflow-x-auto"><table class="w-full text-sm"><thead class="text-left text-slate-400"><tr><th>Name</th><th>Image</th><th>Labels</th><th>Standby</th><th>Timeout</th><th>Cache</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>${form}</div>`;
}

export function renderTargets(targets: Json[], profiles: Json[], creds: Json[], editing: Json | null, testResult: string): string {
  const t = editing ?? {};
  const profName = (id: number) => profiles.find((p) => p.id === id)?.name ?? "?";
  const rows = targets
    .map(
      (x) => `<tr class="border-t border-slate-800"><td class="py-2">${h(x.name)} <span class="text-xs text-slate-500">${x.kind}</span>${x.error ? `<div class="text-xs text-red-400">${h(x.error)}</div>` : ""}</td>
      <td>${h(profName(x.profileId))}</td><td>${x.active ?? 0} / ${x.maxConcurrency}</td><td>${x.minWarm}</td>
      <td>${x.enabled ? '<span class="text-emerald-400">enabled</span>' : '<span class="text-slate-500">disabled</span>'}</td>
      <td class="text-right space-x-1"><button data-action="target-toggle" data-id="${x.id}" class="${btnGhost}">${x.enabled ? "Disable" : "Enable"}</button><button data-action="target-edit" data-id="${x.id}" class="${btnGhost}">Edit</button><button data-action="target-delete" data-id="${x.id}" class="${btnDanger}">Delete</button></td></tr>`,
    )
    .join("");
  const form = `<form data-form="target" data-id="${t.id ?? ""}" class="${card} grid gap-3 md:grid-cols-2">
    <h2 class="font-semibold md:col-span-2">${t.id ? `Edit ${h(t.name)}` : "Add repository or organization"}</h2>
    ${field("Type", `<select name="kind" class="${input}"><option value="repo" ${t.kind === "org" ? "" : "selected"}>Repository (owner/repo)</option><option value="org" ${t.kind === "org" ? "selected" : ""}>Organization</option></select>`)}
    ${field("Name", `<input name="name" required value="${h(t.name ?? "")}" placeholder="owner/repo or org" class="${input}">`)}
    ${field("Runner profile", `<select name="profileId" class="${input}">${profiles.map((p) => `<option value="${p.id}" ${t.profileId === p.id ? "selected" : ""}>${h(p.name)}${p.isUniversal ? " (universal)" : ""}</option>`).join("")}</select>`)}
    ${field("Saved credential", `<select name="credentialId" class="${input}"><option value="">— enter new PAT below —</option>${creds.map((c) => `<option value="${c.id}" ${t.credentialId === c.id ? "selected" : ""}>${h(c.name)}</option>`).join("")}</select>`)}
    ${field("GitHub PAT", `<input name="token" type="password" autocomplete="off" placeholder="${t.id ? "leave blank to keep" : "ghp_… / github_pat_…"}" class="${input}">`, "Stored encrypted; never shown again.")}
    ${field("Credential name", `<input name="credentialName" placeholder="defaults to target name" class="${input}">`)}
    ${field("Max concurrency", `<input name="maxConcurrency" type="number" min="1" value="${t.maxConcurrency ?? 2}" class="${input}">`, "Bounded by GLOBAL_MAX_RUNNERS.")}
    ${field("MIN_WARM_RUNNERS", `<input name="minWarm" type="number" min="0" value="${t.minWarm ?? 0}" class="${input}">`)}
    <label class="flex items-center gap-2 text-sm"><input type="checkbox" name="enabled" ${t.enabled === false ? "" : "checked"}> Enabled</label>
    <div class="md:col-span-2 flex flex-wrap gap-2 items-center"><button class="${btnPrimary}">Save</button>
      <button type="button" data-action="test-token" class="${btnGhost}">Test Token</button>
      ${t.id ? `<button type="button" data-action="target-cancel" class="${btnGhost}">Cancel</button>` : ""}
      ${testResult ? `<span class="text-sm" data-test-result>${h(testResult)}</span>` : ""}</div>
  </form>`;
  const credRows = creds
    .map((c) => `<li class="flex justify-between items-center py-1"><span>${h(c.name)}</span><button data-action="cred-delete" data-id="${c.id}" class="${btnDanger}">Delete</button></li>`)
    .join("");
  return `<div class="space-y-4"><div class="${card} overflow-x-auto"><table class="w-full text-sm"><thead class="text-left text-slate-400"><tr><th>Target</th><th>Profile</th><th>Active</th><th>Warm</th><th>Status</th><th></th></tr></thead><tbody>${rows || '<tr><td class="py-2 text-slate-500">No targets yet.</td></tr>'}</tbody></table></div>
    ${form}<div class="${card}"><h2 class="font-semibold mb-2">Saved credentials</h2><ul class="text-sm">${credRows || '<li class="text-slate-500">None</li>'}</ul></div></div>`;
}

const STATUS_CLASS: Record<string, string> = { succeeded: "text-emerald-400", failed: "text-red-400", timeout: "text-amber-400", cancelled: "text-slate-400" };

export function renderJobs(jobs: Json[], detail: Json | null): string {
  const rows = jobs
    .map(
      (j) => `<tr class="border-t border-slate-800 hover:bg-slate-800/50 cursor-pointer" data-action="job-open" data-id="${j.id}">
      <td class="py-2">${h(j.target)}</td><td>${h(j.jobName)}</td><td>${h(j.profile)}</td><td>${formatDuration(j.durationSec)}</td>
      <td class="${STATUS_CLASS[j.status] ?? ""}">${j.status}</td><td class="text-xs text-slate-400">${new Date(j.finishedAt).toLocaleString()}</td></tr>`,
    )
    .join("");
  const detailHtml = detail
    ? `<div class="${card}"><div class="flex justify-between mb-2"><h2 class="font-semibold">${h(detail.jobName)} · ${h(detail.target)}</h2><button data-action="job-close" class="${btnGhost}">Close</button></div>
       <div data-job-log class="font-mono text-xs max-h-[28rem] overflow-y-auto bg-black/40 rounded-md p-2">${detail.log
         .split("\n")
         .map((l: string) => `<div class="log-${classifyLine(l)} whitespace-pre-wrap">${h(l)}</div>`)
         .join("")}</div></div>`
    : "";
  return `<div class="space-y-4">${detailHtml}<div class="${card} overflow-x-auto"><table class="w-full text-sm"><thead class="text-left text-slate-400"><tr><th>Repo</th><th>Job</th><th>Profile</th><th>Duration</th><th>Status</th><th>Finished</th></tr></thead><tbody>${rows || '<tr><td class="py-2 text-slate-500">No jobs yet.</td></tr>'}</tbody></table></div></div>`;
}

export function renderCache(c: Json, now: number): string {
  const rows = c.images
    .map(
      (i: Json) => `<tr class="border-t border-slate-800"><td class="py-2 font-mono text-xs">${h(i.ref)}</td><td>${h(i.size)}</td><td>${ago(i.createdAt, now)}</td>
      <td class="${i.expiresAt < now ? "text-amber-400" : ""}">${i.expiresAt < now ? "expired" : `${formatDuration(Math.round((i.expiresAt - now) / 1000))} left`}</td>
      <td class="text-right"><button data-action="cache-clear-image" data-ref="${h(i.ref)}" class="${btnDanger}">Clear</button></td></tr>`,
    )
    .join("");
  const disk = Object.entries(c.disk as Record<string, number>)
    .map(([k, v]) => `<li class="flex justify-between"><span>.cache/${h(k)}</span><span>${formatBytes(v)}</span></li>`)
    .join("");
  return `<div class="space-y-4"><div class="${card} overflow-x-auto"><h2 class="font-semibold mb-2">Cached images (TTL ${c.ttlDays} days)</h2>
    <table class="w-full text-sm"><thead class="text-left text-slate-400"><tr><th>Image</th><th>Size</th><th>Age</th><th>TTL</th><th></th></tr></thead><tbody>${rows || '<tr><td class="py-2 text-slate-500">No cached images.</td></tr>'}</tbody></table></div>
    <div class="${card}"><h2 class="font-semibold mb-2">Shared host caches</h2><ul class="text-sm space-y-1">${disk}</ul>
    <div class="flex gap-2 mt-3"><button data-action="cache-clear-disk" class="${btnGhost}">Clear disk caches</button><button data-action="cache-clear-all" class="${btnDanger}">Clear all caches</button></div></div></div>`;
}

export function renderSettings(s: Json): string {
  return `<form data-form="settings" class="${card} grid gap-3 md:grid-cols-2 max-w-3xl">
    ${field("GLOBAL_MAX_RUNNERS", `<input name="globalMaxRunners" type="number" min="1" value="${s.globalMaxRunners}" class="${input}">`)}
    ${field("POLL_INTERVAL (s)", `<input name="pollInterval" type="number" min="1" value="${s.pollInterval}" class="${input}">`)}
    ${field("CACHE_TTL_DAYS", `<input name="cacheTtlDays" type="number" min="0" value="${s.cacheTtlDays}" class="${input}">`, "0 disables the docker-commit cache.")}
    ${field("GitHub webhook secret", `<input name="webhookSecret" type="password" value="${h(s.webhookSecret)}" class="${input}">`, "Enables POST /api/webhooks/github (workflow_job).")}
    ${field("Discord webhook URL", `<input name="discordWebhook" value="${h(s.discordWebhook)}" class="${input}">`)}
    ${field("ntfy URL", `<input name="ntfyUrl" value="${h(s.ntfyUrl)}" placeholder="https://ntfy.sh/my-topic" class="${input}">`)}
    <div class="md:col-span-2 flex gap-2"><button class="${btnPrimary}">Save settings</button><button type="button" data-action="test-alert" class="${btnGhost}">Send Test Alert</button></div>
  </form>`;
}

export function formData(form: HTMLFormElement): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (const el of Array.from(form.elements) as HTMLInputElement[]) {
    if (!el.name) continue;
    out[el.name] = el.type === "checkbox" ? el.checked : el.value;
  }
  return out;
}

export class App {
  tab: Tab = "dashboard";
  flash = "";
  logs: LogEntry[] = [];
  filter: string | null = null;
  status: Json = null;
  editingProfile: Json | null = null;
  editingTarget: Json | null = null;
  jobDetail: Json | null = null;
  testResult = "";
  authed = false;
  private es: EventSource | null = null;
  private poll: ReturnType<typeof setInterval> | null = null;
  private data: Json = {};

  constructor(
    readonly root: HTMLElement,
    private d: AppDeps,
  ) {
    root.addEventListener("click", (e) => void this.onClick(e));
    root.addEventListener("submit", (e) => void this.onSubmit(e));
  }

  async api(method: string, path: string, payload?: unknown): Promise<Json> {
    const res = await this.d.fetch(path, {
      method,
      headers: payload !== undefined ? { "Content-Type": "application/json" } : {},
      body: payload !== undefined ? JSON.stringify(payload) : undefined,
      credentials: "same-origin",
    });
    const data = await res.json();
    if (res.status === 401 && this.authed) {
      this.teardown();
      await this.boot();
    }
    if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
    return data;
  }

  async boot(): Promise<void> {
    const st = await this.api("GET", "/api/auth/state");
    this.authed = st.authenticated;
    if (!st.authenticated) {
      this.root.innerHTML = renderAuth(st.setupRequired);
      return;
    }
    this.connectLogs();
    this.poll = this.d.setInterval(() => void this.refreshStatus(), 2000);
    await this.show(this.tab);
  }

  teardown(): void {
    this.authed = false;
    this.es?.close();
    this.es = null;
    if (this.poll) this.d.clearInterval(this.poll);
    this.poll = null;
  }

  connectLogs(): void {
    this.es = new this.d.EventSource("/api/logs/stream");
    this.es.onmessage = (ev) => {
      this.logs.push(JSON.parse(ev.data));
      if (this.logs.length > 3000) this.logs.shift();
      this.renderLogs();
    };
  }

  renderLogs(): void {
    const el = this.root.querySelector<HTMLElement>("[data-logs]");
    if (!el) return;
    const stick = el.scrollTop + el.clientHeight >= el.scrollHeight - 20;
    el.innerHTML = renderLogLines(this.logs, this.filter);
    if (stick) el.scrollTop = el.scrollHeight;
  }

  async refreshStatus(): Promise<void> {
    if (this.tab !== "dashboard") return;
    try {
      this.status = await this.api("GET", "/api/status");
      this.render();
    } catch {
      /* transient; next poll retries */
    }
  }

  async show(tab: Tab): Promise<void> {
    this.tab = tab;
    try {
      if (tab === "dashboard") this.status = await this.api("GET", "/api/status");
      if (tab === "profiles") this.data.profiles = await this.api("GET", "/api/profiles");
      if (tab === "targets") {
        [this.data.targets, this.data.profiles, this.data.creds] = await Promise.all([
          this.api("GET", "/api/targets"),
          this.api("GET", "/api/profiles"),
          this.api("GET", "/api/credentials"),
        ]);
      }
      if (tab === "jobs") this.data.jobs = await this.api("GET", "/api/jobs?limit=200");
      if (tab === "cache") this.data.cache = await this.api("GET", "/api/cache");
      if (tab === "settings") this.data.settings = await this.api("GET", "/api/settings");
    } catch (e) {
      this.flash = (e as Error).message;
    }
    this.render();
  }

  render(): void {
    if (!this.authed) return;
    const now = Date.now();
    const views: Record<Tab, () => string> = {
      dashboard: () => (this.status ? renderDashboard(this.status, this.logs, this.filter, now) : ""),
      profiles: () => renderProfiles(this.data.profiles ?? [], this.editingProfile),
      targets: () => renderTargets(this.data.targets ?? [], this.data.profiles ?? [], this.data.creds ?? [], this.editingTarget, this.testResult),
      jobs: () => renderJobs(this.data.jobs ?? [], this.jobDetail),
      cache: () => (this.data.cache ? renderCache(this.data.cache, now) : ""),
      settings: () => (this.data.settings ? renderSettings(this.data.settings) : ""),
    };
    const active = document.activeElement as HTMLInputElement | null;
    // Avoid clobbering a form the operator is typing into during status polls.
    if (active && active.form && this.root.contains(active)) return;
    this.root.innerHTML = renderShell(this.tab, views[this.tab](), this.flash);
  }

  async run(fn: () => Promise<unknown>, success: string): Promise<void> {
    try {
      await fn();
      this.flash = success;
    } catch (e) {
      this.flash = (e as Error).message;
    }
    await this.show(this.tab);
  }

  async onClick(e: Event): Promise<void> {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-action]");
    if (!el) return;
    const a = el.dataset.action!;
    const id = Number(el.dataset.id);
    switch (a) {
      case "tab":
        this.flash = "";
        return this.show(el.dataset.tab as Tab);
      case "logout":
        await this.api("POST", "/api/auth/logout", {});
        this.teardown();
        return this.boot();
      case "filter":
        this.filter = el.dataset.runner || null;
        return this.render();
      case "drain":
        return this.run(() => this.api("POST", "/api/actions/drain", {}), "Draining: no new jobs; standby runners removed.");
      case "resume":
        return this.run(() => this.api("POST", "/api/actions/resume", {}), "Resumed.");
      case "kill-all":
        if (!this.d.confirm("Force-kill every runner and sibling container?")) return;
        return this.run(() => this.api("POST", "/api/actions/kill-all", {}), "All runners killed.");
      case "spawn":
        return this.run(() => this.api("POST", "/api/actions/spawn", {}), "Spawned a standby runner.");
      case "profile-edit":
        this.editingProfile = this.data.profiles.find((p: Json) => p.id === id);
        return this.render();
      case "profile-cancel":
        this.editingProfile = null;
        return this.render();
      case "profile-delete":
        if (!this.d.confirm("Delete this profile?")) return;
        return this.run(() => this.api("DELETE", `/api/profiles/${id}`, {}), "Profile deleted.");
      case "target-edit":
        this.editingTarget = this.data.targets.find((t: Json) => t.id === id);
        return this.render();
      case "target-cancel":
        this.editingTarget = null;
        return this.render();
      case "target-toggle": {
        const t = this.data.targets.find((x: Json) => x.id === id);
        return this.run(() => this.api("PUT", `/api/targets/${id}`, { ...t, enabled: !t.enabled }), "Target updated.");
      }
      case "target-delete":
        if (!this.d.confirm("Remove this target?")) return;
        return this.run(() => this.api("DELETE", `/api/targets/${id}`, {}), "Target removed.");
      case "cred-delete":
        if (!this.d.confirm("Delete this credential?")) return;
        return this.run(() => this.api("DELETE", `/api/credentials/${id}`, {}), "Credential deleted.");
      case "test-token": {
        const f = formData(el.closest("form")!);
        try {
          const r = await this.api("POST", "/api/targets/test-token", {
            kind: f.kind,
            name: f.name,
            token: f.token || undefined,
            credentialId: f.credentialId ? Number(f.credentialId) : undefined,
          });
          this.testResult = `${r.ok ? "✔" : "✖"} ${r.message}`;
        } catch (err) {
          this.testResult = `✖ ${(err as Error).message}`;
        }
        this.editingTarget = { ...(this.editingTarget ?? {}), ...f, profileId: Number(f.profileId), credentialId: Number(f.credentialId) || null };
        return this.render();
      }
      case "job-open":
        this.jobDetail = await this.api("GET", `/api/jobs/${id}`);
        return this.render();
      case "job-close":
        this.jobDetail = null;
        return this.render();
      case "cache-clear-image":
        return this.run(() => this.api("POST", "/api/cache/clear", { image: el.dataset.ref }), "Image removed.");
      case "cache-clear-disk":
        return this.run(() => this.api("POST", "/api/cache/clear", { disk: true }), "Disk caches cleared.");
      case "cache-clear-all":
        if (!this.d.confirm("Clear every cached image and disk cache?")) return;
        return this.run(() => this.api("POST", "/api/cache/clear", { all: true }), "All caches cleared.");
      case "test-alert":
        return this.run(async () => {
          const r = await this.api("POST", "/api/settings/test-alert", {});
          if (!r.ok) throw new Error(`Alert errors: ${r.errors.join("; ")}`);
        }, "Test alert sent.");
    }
  }

  async onSubmit(e: Event): Promise<void> {
    e.preventDefault();
    const form = e.target as HTMLFormElement;
    const f = formData(form);
    const id = form.dataset.id;
    switch (form.dataset.form) {
      case "setup":
      case "login":
        try {
          await this.api("POST", `/api/auth/${form.dataset.form}`, { password: f.password });
          await this.boot();
        } catch (err) {
          this.root.innerHTML = renderAuth(form.dataset.form === "setup", (err as Error).message);
        }
        return;
      case "profile":
        (document.activeElement as HTMLElement | null)?.blur();
        this.editingProfile = null;
        return this.run(
          () => this.api(id ? "PUT" : "POST", id ? `/api/profiles/${id}` : "/api/profiles", f),
          "Profile saved.",
        );
      case "target": {
        (document.activeElement as HTMLElement | null)?.blur();
        const payload = { ...f, credentialId: f.credentialId ? Number(f.credentialId) : null, profileId: Number(f.profileId) };
        this.editingTarget = null;
        this.testResult = "";
        return this.run(() => this.api(id ? "PUT" : "POST", id ? `/api/targets/${id}` : "/api/targets", payload), "Target saved.");
      }
      case "settings":
        (document.activeElement as HTMLElement | null)?.blur();
        return this.run(() => this.api("PUT", "/api/settings", f), "Settings saved.");
    }
  }
}

export function autoStart(w: Json): App | null {
  const el = w.document?.getElementById("app");
  if (!el || w.__GHR_TEST__) return null;
  const app = new App(el, {
    fetch: w.fetch.bind(w),
    EventSource: w.EventSource,
    setInterval: w.setInterval.bind(w),
    clearInterval: w.clearInterval.bind(w),
    confirm: w.confirm.bind(w),
  });
  void app.boot();
  return app;
}

autoStart(globalThis);
