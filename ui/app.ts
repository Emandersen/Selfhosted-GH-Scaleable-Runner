import { classifyLine, escapeHtml as h, formatBytes, formatDuration, hideBanner } from "../src/shared.ts";

type Json = any;
export type Tab = "setup" | "dashboard" | "profiles" | "targets" | "nodes" | "runs" | "jobs" | "cache" | "settings";
const TABS: [Tab, string][] = [
  ["dashboard", "dashboard"],
  ["profiles", "profiles"],
  ["targets", "repos & orgs"],
  ["nodes", "nodes"],
  ["runs", "runs"],
  ["jobs", "history"],
  ["cache", "cache"],
  ["settings", "settings"],
];

const KEY_TABS: Record<string, Tab> = { a: "runs", d: "dashboard", p: "profiles", r: "targets", n: "nodes", h: "jobs", c: "cache", s: "settings" };

export interface AppDeps {
  fetch: typeof fetch;
  EventSource: { new (url: string): EventSource };
  /** Debug terminals (#20). */
  WebSocket: { new (url: string): WebSocket };
  /** ws:// or wss:// origin of this page. */
  wsBase: string;
  setInterval: typeof setInterval;
  clearInterval: typeof clearInterval;
  confirm: (msg: string) => boolean;
  /** location.hash at boot; the GitHub App setup redirect lands on `#targets:synced:N` / `#targets:error:msg`. */
  hash?: string;
}

export interface LogEntry {
  seq: number;
  ts: number;
  runner: string;
  line: string;
}

const DASH = '<span class="dim">—</span>';

function field(label: string, html: string, hint = "", cls = ""): string {
  return `<label${cls ? ` class="${cls}"` : ""}><span>${label}</span>${html}${hint ? `<span class="hint">${hint}</span>` : ""}</label>`;
}

function table(head: string[], rows: string, empty: string, cols = head.length): string {
  const th = head.map((c) => `<th${c.startsWith(">") ? ' class="r"' : ""}>${c.replace(/^>/, "")}</th>`).join("");
  return `<div class="scroll"><table><thead><tr>${th}</tr></thead><tbody>${rows || `<tr class="empty"><td colspan="${cols}">${empty}</td></tr>`}</tbody></table></div>`;
}

export function ago(ts: number | null, now: number): string {
  if (!ts) return "never";
  return `${formatDuration(Math.max(0, Math.round((now - ts) / 1000)))} ago`;
}

export function renderLogLines(lines: LogEntry[], filter: string | null, seen = new Set<string>()): string {
  const visible = hideBanner(lines, seen).filter((l) => !filter || l.runner === filter);
  if (!visible.length) return `<div class="dim" data-empty>no log output yet</div>`;
  return visible
    .map((l) => `<div class="log-${classifyLine(l.line)}"><span class="ts">${new Date(l.ts).toLocaleTimeString()} ${h(l.runner)}</span> ${h(l.line)}</div>`)
    .join("");
}

/** Why a GitHub sign-in bounced back (#24). */
export function loginError(hash: string): string {
  if (hash === "#login:denied") return "your GitHub account has no role here: ask an admin to add it to GITHUB_ROLE_MAP";
  if (hash === "#login:error") return "GitHub sign-in failed; try again";
  return "";
}

export function renderAuth(setup: boolean, error = "", github = false): string {
  return `<form data-form="${setup ? "setup" : "login"}" class="auth">
      <div class="brand">GHAAR</div>
      <p class="note">${setup ? "first boot — choose an admin password (min 8 chars)" : "github automatic actions runner"}</p>
      <div class="form" style="padding:0;border:0">${field("password", `<input name="password" type="password" required minlength="${setup ? 8 : 1}" autofocus>`)}</div>
      ${error ? `<p class="err" data-error>${h(error)}</p>` : ""}
      <button class="btn pri">${setup ? "save & continue" : "sign in"}</button>
      ${github && !setup ? '<a class="btn" href="/api/auth/github" data-github-login>sign in with GitHub</a>' : ""}
    </form>`;
}

export function renderShell(tab: Tab, body: string, flash: string, meta = "", setupPending = false): string {
  return `<header class="bar">
      <span class="brand">GHAAR ▸</span>
      <nav class="tabs">${TABS.map(([id, label]) => `<button data-action="tab" data-tab="${id}" class="tab${id === tab ? " on" : ""}">${label}</button>`).join("")}</nav>
      <span class="meta"><span data-meta>${meta}</span><button data-action="logout" class="tab">logout</button></span>
    </header>
    ${flash ? `<div class="flash toast" role="status"><span data-flash>${h(flash)}</span> <button data-action="flash-dismiss" class="tab" aria-label="dismiss">✕</button></div>` : ""}
    ${setupPending && tab !== "setup" ? `<div class="flash" data-setup-banner>setup isn't finished — <button data-action="tab" data-tab="setup" class="tab">continue setup</button></div>` : ""}
    <main>${body}</main>`;
}

/** Watcher + API status for the top bar. */
export function renderMeta(s: Json): string {
  const polling = s.watcher.running && !s.draining;
  const api = s.watcher.api;
  const rate = s.watcher.rate;
  const low = rate.remaining !== null && rate.remaining < rate.limit * 0.2;
  const lag = s.eventLoop?.maxLagMs ?? 0;
  const loop = lag >= 1000 ? `<span class="warn" data-lag title="the orchestrator's event loop was blocked; the UI was unresponsive meanwhile">stalled ${(lag / 1000).toFixed(1)}s</span> ` : "";
  return `${loop}<span class="${polling ? "ok" : "warn"} dot">${s.draining ? "draining" : polling ? "polling" : "paused"}</span>
    <span data-rate title="${rate.remaining === null ? "rate limit not known yet" : `${rate.remaining}/${rate.limit} requests left this hour`}">api <span class="${low ? "warn" : "hi"}">${api?.lastHour ?? 0} req/h</span>${api?.requests ? ` <span class="dim" title="polls answered 304 Not Modified (free)">· ${Math.round((api.notModified / api.requests) * 100)}% free</span>` : ""}</span>`;
}

const RUN_ICON: Record<string, string> = { success: '<span class="ok">✔</span>', failure: '<span class="err">✖</span>', cancelled: '<span class="dim">⊘</span>', skipped: '<span class="dim">↷</span>' };
const runIcon = (status: string, conclusion: string | null) => (status === "completed" ? (RUN_ICON[conclusion ?? ""] ?? '<span class="warn">!</span>') : status === "in_progress" ? '<span class="warn">●</span>' : '<span class="dim">○</span>');
const dur = (s: number | null) => (s === null ? DASH : formatDuration(s));

/** Runs tab (#82): recent workflow runs of the targets' repos. */
export function renderRuns(rows: Json[], now: number): string {
  const body = rows
    .map((r) => `<tr class="click" data-action="run-open" data-repo="${h(r.repo)}" data-id="${r.id}"><td>${runIcon(r.status, r.conclusion)}</td><td class="hi">${h(r.workflow)}<div class="dim">${h(r.title)}</div></td><td>${h(r.repo)}</td><td>${h(r.branch)}</td><td class="dim">${h(r.event)} · ${h(r.actor)}</td><td class="r dim">${ago(r.createdAt, now)}</td></tr>`)
    .join("");
  return `<h2>workflow runs <span class="dim">· targets' repos, newest first</span></h2>${table(["", "workflow", "repo", "branch", "trigger", ">started"], body, "no runs yet (or no target can read them)")}`;
}

/** One run: its jobs with queue wait, runner and a step timeline. */
export function renderRun(d: Json): string {
  const run = d.run;
  const jobs = (d.jobs as Json[])
    .map((j) => {
      const longest = Math.max(1, ...(j.steps as Json[]).map((s) => s.durationSec ?? 0));
      const steps = (j.steps as Json[])
        .map((s) => `<div class="step" title="${h(s.name)} · ${dur(s.durationSec)}">${runIcon(s.status, s.conclusion)} <span class="step-name">${h(s.name)}</span><span class="bar" style="width:${Math.max(2, Math.round(((s.durationSec ?? 0) / longest) * 100))}%"></span><span class="dim">${dur(s.durationSec)}</span></div>`)
        .join("");
      return `<div class="job" data-job="${j.id}"><div class="row">${runIcon(j.status, j.conclusion)} <b>${h(j.name)}</b> ${j.ghaar ? '<span class="tag">ghaar</span>' : ""}<span class="dim">${j.runner ? h(j.runner) : "no runner yet"} · waited ${dur(j.waitSec)} · ran ${dur(j.durationSec)}</span>
        <button data-action="run-log" data-repo="${h(run.repo)}" data-id="${j.id}" data-name="${h(j.name)}" class="btn">log</button></div>${steps}</div>`;
    })
    .join("");
  return `<p class="row"><button data-action="run-back" class="btn">← runs</button> ${runIcon(run.status, run.conclusion)} <b>${h(run.workflow)}</b> <span class="dim">${h(run.repo)} · ${h(run.branch)} · ${h(run.title)}</span> <a href="${h(run.url)}" target="_blank" rel="noopener">on GitHub ↗</a></p>${jobs || '<p class="dim">no jobs</p>'}`;
}

/** A job's log: ::group:: sections folded, search filters lines. */
export function renderRunLog(l: Json): string {
  const sections = (l.sections as Json[])
    .map((s) => {
      const lines = (s.lines as string[]).map((x) => `<div data-log-line>${h(x)}</div>`).join("");
      return s.title ? `<details data-log-section><summary>${h(s.title)}</summary><div class="logs" style="height:auto">${lines}</div></details>` : `<div class="logs" style="height:auto" data-log-section>${lines}</div>`;
    })
    .join("");
  return `<p class="row"><button data-action="run-back" class="btn">← jobs</button> <b>${h(l.job)}</b> <input data-log-search type="search" placeholder="search the log" aria-label="search the log"></p>${sections || '<p class="dim">empty log</p>'}`;
}

/** Hides log lines that don't match; opens sections that contain a match. */
export function filterLog(root: HTMLElement, query: string): void {
  const q = query.trim().toLowerCase();
  for (const line of Array.from(root.querySelectorAll<HTMLElement>("[data-log-line]"))) line.hidden = !!q && !line.textContent!.toLowerCase().includes(q);
  for (const sec of Array.from(root.querySelectorAll<HTMLElement>("details[data-log-section]"))) (sec as HTMLDetailsElement).open = !!q && !!sec.querySelector("[data-log-line]:not([hidden])");
}

/** Storage warnings from the startup check (#84), with the fix. */
function storageCards(s: Json): string {
  return (s.storage ?? []).map((c: Json) => `<div class="flash warn" data-storage><b>${h(c.name)}</b>: ${h(c.detail)} <span class="dim">Fix: ${h(c.fix)}</span></div>`).join("");
}

export function renderDashboard(s: Json, logs: LogEntry[], filter: string | null, now: number): string {
  const c = s.capacity;
  const pct = (n: number) => `${Math.min(100, (n / c.max) * 100)}%`;
  const runners = s.runners as Json[];
  const rows = runners
    .map(
      (r) => `<tr class="click${filter === r.name ? " sel" : ""}" data-action="filter" data-runner="${h(r.name)}">
        <td class="hi">${h(r.name)}${r.node && r.node !== "local" ? ` <span class="tag">@${h(r.node)}</span>` : ""}</td><td class="${r.kind === "active" ? "warn" : "ok"}">${r.kind}</td><td>${h(r.profile)}</td>
        <td>${r.target ? h(r.target) : DASH}</td><td>${r.jobName ? h(r.jobName) : DASH}</td><td class="r dim">${ago(r.assignedAt ?? r.startedAt, now).replace(" ago", "")}</td></tr>`,
    )
    .join("");
  return `${storageCards(s)}<div class="cap">
      <span class="dim">CAPACITY</span>
      <span class="meter"><i class="a" style="width:${pct(c.active)}"></i><i class="s" style="width:${pct(c.standby)}"></i></span>
      <span data-capacity><span class="warn">${c.active} active</span> · <span class="ok">${c.standby} standby</span> / ${c.max}</span>
      <span class="dim">last poll ${ago(s.watcher.lastPollAt, now)}</span>
      ${s.disk ? `<span class="${s.disk.paused ? "err" : "dim"}" data-disk title="${h(s.disk.path)}">disk ${s.disk.freePct}% free</span>` : ""}
      ${s.queueWait?.n ? `<span class="dim" data-queue-wait title="time from GitHub queueing a job to GHAAR assigning a runner, last 24h (${s.queueWait.n} jobs)">queue wait p50 ${formatDuration(Math.round(s.queueWait.p50))} · p95 ${formatDuration(Math.round(s.queueWait.p95))}</span>` : ""}
      <span class="row" style="margin-left:auto">
        ${s.draining ? `<button data-action="resume" class="btn pri">resume</button>` : `<button data-action="drain" class="btn">drain</button>`}
        <button data-action="kill-all" class="btn bad">kill all</button>
        <button data-action="spawn" class="btn">spawn standby</button>
        <button data-action="prepull" class="btn" title="docker pull every profile's image now (runs daily at PREPULL_AT if set)">pull images</button>
      </span>
    </div>
    ${s.maintenance ? `<div class="warn" data-maintenance>maintenance window ${s.maintenance.phase === "active" ? "in progress" : "starting soon"}: ${new Date(s.maintenance.start).toISOString().slice(0, 16).replace("T", " ")} – ${new Date(s.maintenance.end).toISOString().slice(11, 16)} UTC${s.maintenance.autoDrained ? " · drained automatically, resumes after" : s.draining ? "" : " · resumed by hand"}</div>` : ""}
    ${(s.crashPaused ?? []).map((p: Json) => `<div class="flash warn" data-paused>profile <b>${h(p.name)}</b> is paused: its runners keep failing at startup. Fix the profile (image, entrypoint, flags) and save it, or <button data-action="resume" class="btn">resume</button></div>`).join("")}
    ${s.waiting?.length ? `<div class="warn" data-waiting>${(s.waiting as Json[]).map((w) => `waiting: ${h(w.target)} job ${w.jobId} · ${h(w.reason)}`).join("<br>")}</div>` : ""}
    ${s.watcher.lastError ? `<div class="err">watcher: ${h(s.watcher.lastError)}</div>` : ""}
    ${s.disk?.paused ? `<div class="err" data-disk-paused>disk almost full (${s.disk.freePct}% free on ${h(s.disk.path)}): not starting new runners until space is freed</div>` : ""}
    ${s.lastError ? `<div class="err">${h(s.lastError)}</div>` : ""}
    <div class="split">
      <section><h2>runners</h2>
        ${table(["runner", "kind", "profile", "target", "job", ">age"], rows, "no runners")}
        <p class="note"><button data-action="filter" data-runner="" class="tab${filter ? "" : " on"}">all runners (combined log)</button></p>
      </section>
      <section><h2>log${filter ? ` · ${h(filter)}` : ""}</h2><div data-logs class="logs">${renderLogLines(logs, filter)}</div></section>
    </div>
    ${s.versions ? `<p class="note" data-versions>ghaar ${h(s.versions.ghaar)} · runner ${h(s.versions.runner ?? "?")} · schema ${s.versions.schema}</p>` : ""}`;
}

/** " · GPU: AMD … 16.0 GB" for a node's detected GPUs (#72). */
export function gpuText(gpus: Json[] | undefined): string {
  if (!gpus?.length) return "";
  return ` · <span data-gpus>GPU: ${gpus.map((g) => `${h(g.name)}${g.memBytes ? ` ${formatBytes(g.memBytes)}` : ""}`).join(", ")}</span>`;
}

/** "universal 1 · cuda 2" for a node's opt-in standby, or "on demand" (#17). */
export function standbyText(s: Record<string, number> | undefined): string {
  const e = Object.entries(s ?? {});
  return e.length ? e.map(([k, v]) => `${h(k)} ${v}`).join(" · ") : '<span class="dim">on demand</span>';
}

/** Kept failed containers with a terminal (#20). */
export function renderDebug(sessions: Json[], term: { id: string; out: string } | null, now: number): string {
  if (!sessions.length && !term) return "";
  const rows = sessions
    .map(
      (s) => `<tr><td class="hi">${h(s.container)}</td><td>${h(s.target)}</td><td>${h(s.jobName)}</td><td class="r dim">${Math.max(0, Math.ceil((s.expiresAt - now) / 60_000))} min left</td>
      <td class="r"><span class="row" style="justify-content:flex-end"><button data-action="debug-term" data-session="${h(s.id)}" class="btn pri">terminal</button><button data-action="debug-release" data-session="${h(s.id)}" class="btn bad">release</button></span></td></tr>`,
    )
    .join("");
  const panel = term
    ? `<div data-term="${h(term.id)}"><pre class="logs" data-term-out>${h(term.out)}</pre>
      <form data-form="term" class="row"><input name="line" autocomplete="off" spellcheck="false" placeholder="command, Enter to run (every line is audited)" style="flex:1"><button class="btn pri">run</button><button type="button" data-action="debug-term-close" class="btn">close</button></form></div>`
    : "";
  return `<section data-debug><h2>debug · failed job containers kept for inspection</h2>${table(["container", "target", "job", ">expires", ""], rows, "none")}${panel}</section>`;
}

/** A list field that may come back from a form as a string. */
const csv = (v: unknown): string => (Array.isArray(v) ? v.join(", ") : String(v ?? ""));

/** Domains audited jobs looked up, newest first; new ones flagged; the generated allowlist (#61). */
export function renderEgress(e: Json | null, now: number): string {
  if (!e?.domains?.length) return "";
  const rows = (e.domains as Json[])
    .map((d) => `<tr><td class="hi">${h(d.domain)}${now - d.firstSeen < 86_400_000 ? ' <span class="tag warn">new</span>' : ""}</td><td>${h(d.repo)}</td><td class="r">${d.count}</td><td class="dim">${h((d.jobs as string[])[0] ?? "")}</td><td class="dim">${ago(d.lastSeen, now)}</td></tr>`)
    .join("");
  return `<h2>egress (audit) <span class="dim">· DNS lookups by audited profiles; nothing is blocked</span></h2>${table(["domain", "repo", ">lookups", "last job", "last seen"], rows, "")}
    <details data-allowlist><summary>generated allowlist (${(e.allowlist as string[]).length})</summary><pre class="logs" style="height:auto">${(e.allowlist as string[]).map(h).join("\n")}</pre></details>`;
}

/** "used/max" with a small meter (#16). */
export function capBar(used: number, max: number): string {
  return `<span class="meter mini"><i class="a" style="width:${Math.min(100, (used / Math.max(1, max)) * 100)}%"></i></span> ${used}/${max}`;
}

/** Compact summary of a profile's resource limits. */
export function limitsText(l: Json = {}): string {
  const parts = [l.cpus && `${l.cpus} cpu`, l.memory && `${l.memory} mem`, l.pidsLimit && `${l.pidsLimit} pids`, l.gpus && `gpu ${l.gpus}`, l.shmSize && `${l.shmSize} shm`].filter(Boolean);
  return parts.length ? h(parts.join(" · ")) : '<span class="dim">unlimited</span>';
}

const PREWARM_CLASS: Record<string, string> = { ready: "ok", warming: "warn", failed: "err", skipped: "dim" };

export function renderProfiles(profiles: Json[], editing: Json | null, prewarm: Record<string, Json> = {}): string {
  const p = editing ?? {};
  const form = `<form data-form="profile" data-id="${p.id ?? ""}" class="form">
    <div class="wide hi">${p.id ? `edit profile: ${h(p.name)}` : "new specialized profile"}</div>
    ${field("name", `<input name="name" required value="${h(p.name ?? "")}" ${p.isUniversal ? "readonly" : ""}>`)}
    ${field("docker image", `<input name="image" value="${h(p.image ?? "")}" placeholder="catthehacker/ubuntu:full-latest">`, "blank = default image")}
    ${field("extra labels", `<input name="labels" value="${h((p.labels ?? []).join(", "))}" placeholder="gpu, php">`, "appended to self-hosted-autoscale")}
    ${field("required node labels", `<input name="nodeLabels" value="${h((p.nodeLabels ?? []).join(", "))}" placeholder="gpu">`, "runners only start on nodes carrying all of these")}
    ${field("RUNNER_ENTRYPOINT", `<input name="entrypoint" value="${h(p.entrypoint ?? "")}">`, "runs before the runner starts")}
    ${field("extra docker flags", `<input name="extraFlags" value="${h(p.extraFlags ?? "")}" placeholder="--memory 8g -v /srv/x:/x">`)}
    ${field("MIN_STANDBY_RUNNERS", `<input name="minStandby" type="number" min="0" value="${p.minStandby ?? 0}">`)}
    ${field("MAX_JOB_MINUTES", `<input name="maxJobMinutes" type="number" min="1" value="${p.maxJobMinutes ?? 60}">`)}
    <label class="check"><input type="checkbox" name="autoCommitCache" ${p.autoCommitCache === false ? "" : "checked"}> AUTO_COMMIT_CACHE</label>
    <details class="wide" data-profile-advanced><summary>advanced: limits, sizing, debug, isolation</summary><div class="form">
    ${field("cpus", `<input name="cpus" value="${h(p.limits?.cpus ?? "")}" placeholder="unlimited">`, "e.g. 2 or 1.5")}
    ${field("memory", `<input name="memory" value="${h(p.limits?.memory ?? "")}" placeholder="unlimited">`, "e.g. 8g; swap is capped to the same")}
    ${field("pids limit", `<input name="pidsLimit" type="number" min="1" value="${p.limits?.pidsLimit ?? ""}" placeholder="unlimited">`)}
    ${field("gpus", `<input name="gpus" value="${h(p.limits?.gpus ?? "")}" placeholder="none">`, "all, a count, or device=0,1")}
    ${field("shm size", `<input name="shmSize" value="${h(p.limits?.shmSize ?? "")}" placeholder="docker default (64m)">`)}
    ${field("max cpu-N", `<input name="maxCpu" type="number" min="1" value="${p.sizeCaps?.cpus ?? ""}" placeholder="machine size">`, "largest cpu-<n> label a job may ask for (SIZED_LABELS)")}
    ${field("max mem-Ng", `<input name="maxMemoryGb" type="number" min="1" value="${p.sizeCaps?.memoryGb ?? ""}" placeholder="machine size">`, "largest mem-<n>g label a job may ask for (SIZED_LABELS)")}
    ${field("keep failed for (min)", `<input name="debugMinutes" type="number" min="0" max="240" value="${p.debugMinutes ?? 0}">`, "0 = off; a failed job's container stays for a debug shell (admins only, audited)")}
    <label class="check" title="logs the domains each job looks up (History tab); never blocks"><input type="checkbox" name="egressAudit" ${p.egressAudit ? "checked" : ""}> egress audit (log DNS lookups)</label>
    <label class="check" title="for untrusted code such as fork PRs"><input type="checkbox" name="isolated" ${p.isolated ? "checked" : ""}> isolated (no docker socket or shared caches)</label>
    </div></details>
    <div class="wide row"><button class="btn pri">save</button>${p.id ? `<button type="button" data-action="profile-cancel" class="btn">cancel</button>` : ""}</div>
  </form>`;
  const rows = profiles
    .map(
      (x) => `<tr><td class="hi">${h(x.name)}${x.isUniversal ? ' <span class="tag">default</span>' : ""}${x.isolated ? ' <span class="tag">isolated</span>' : ""}${x.nodeLabels?.length ? ` <span class="tag" title="required node labels">on ${h(x.nodeLabels.join(" + "))}</span>` : ""}</td>
      <td>${x.image ? h(x.image) : '<span class="dim">(default)</span>'}</td><td>${h(["self-hosted-autoscale", ...x.labels].join(", "))}</td>
      <td class="r">${x.minStandby}</td><td class="r">${x.maxJobMinutes}m</td><td>${limitsText(x.limits)}</td><td>${x.autoCommitCache ? "on" : '<span class="dim">off</span>'}${prewarm[x.id] ? ` <span data-prewarm class="${PREWARM_CLASS[prewarm[x.id].state]}" title="${h(prewarm[x.id].message)}">pre-warm: ${prewarm[x.id].state}</span>` : ""}</td>
      <td class="r"><span class="row" style="justify-content:flex-end">${x.autoCommitCache && !x.isolated ? `<button data-action="profile-prewarm" data-id="${x.id}" class="btn" title="build the cache image from the targets' workflow setup steps now">pre-warm</button>` : ""}<button data-action="profile-edit" data-id="${x.id}" class="btn">edit</button>${x.isUniversal ? "" : `<button data-action="profile-delete" data-id="${x.id}" class="btn bad">delete</button>`}</span></td></tr>`,
    )
    .join("");
  return `<h2>runner profiles</h2>${table(["name", "image", "labels", ">standby", ">timeout", "limits", "cache", ""], rows, "no profiles")}<h2>${p.id ? "edit" : "add"}</h2>${form}`;
}

/** GitHub App panel: one-click app creation, then GitHub's own install / repo-access screen. */
function appForm(a: Json, title: string, blurb: string): string {
  return `<form data-form="github-app" class="form">
      <div class="wide"><span class="hi">${title}</span> <span class="dim">— ${blurb}</span></div>
      ${field("orchestrator url", `<input name="baseUrl" required value="${h(a.suggestedBaseUrl ?? "")}">`, "where your browser reaches this UI; GitHub redirects back here")}
      ${field("app owner org", `<input name="owner" placeholder="(your personal account)">`, "optional: create the app under an organization")}
      <div class="wide row"><button class="btn pri">connect github ↗</button></div>
    </form>`;
}

export function renderGitHubApp(a: Json | null, now = Date.now()): string {
  if (!a) return `<p class="note">loading github app status…</p>`;
  if (!a.configured) {
    return appForm(a, "connect github", "creates a private GitHub App for this orchestrator, then lets you pick which repos/orgs it can use. No PATs needed; tokens are short-lived and minted automatically.");
  }
  // One row per connected app (#75); a private app can only be installed on the account that owns it.
  const apps: Json[] = a.apps ?? [{ id: null, slug: a.slug, owner: null, htmlUrl: a.htmlUrl, installUrl: a.installUrl, error: null }];
  const appRows = apps
    .map((x) => `<tr><td class="hi"><a href="${h(x.htmlUrl)}" target="_blank" rel="noopener">${h(x.slug)}</a></td><td>${x.owner ? h(x.owner) : '<span class="dim">personal</span>'}</td>
      <td>${x.error ? `<span class="err">${h(x.error)}</span>` : ""}</td>
      <td class="r"><span class="row" style="justify-content:flex-end"><a class="btn" href="${h(x.installUrl)}">install / change repo access ↗</a><button data-action="app-disconnect" data-id="${x.id ?? ""}" class="btn bad">disconnect</button></span></td></tr>`)
    .join("");
  const rows = (a.installations as Json[])
    .map((i) => `<tr><td class="hi">${h(i.account)}</td><td>${i.type === "Organization" ? "org" : "user"}</td><td>${i.selection === "all" ? "all repos" : "selected repos"}</td></tr>`)
    .join("");
  return `${table(["github app", "owner", "", ""], appRows, "")}
    <div class="row">
      <button data-action="app-pick" class="btn pri">choose repositories</button>
      <button data-action="app-sync" class="btn">sync targets</button>
    </div>
    ${a.error && !a.apps ? `<p class="err">${h(a.error)}</p>` : ""}
    ${table(["installed on", "type", "access"], rows, "not installed anywhere yet — use “install”")}
    <details data-add-app><summary>add another GitHub App <span class="dim">· e.g. owned by an organization</span></summary>${appForm(a, "add a GitHub App", "a private app can only be installed on its owner, so create one under each organization you want to serve")}</details>
    <details data-more><summary>webhooks &amp; sign in with github <span class="dim">· optional</span></summary>
    ${renderWebhook(a, now)}
    <form data-form="oauth-secret" class="form" data-oauth>
      <div class="wide"><span class="hi">sign in with github</span> <span class="dim">— team members log in with their GitHub account; GITHUB_ROLE_MAP (Settings) decides their role. ${a.oauthSecretSet ? '<span class="ok">client secret set</span>' : "needs the app's client secret"}</span></div>
      ${field("client secret", `<input name="secret" type="text" class="secret" autocomplete="off" spellcheck="false" placeholder="${a.oauthSecretSet ? "set — paste a new one to replace" : "from the app's settings → generate a new client secret"}">`, `<a href="${h(a.settingsUrl ?? a.htmlUrl)}" target="_blank" rel="noopener">app settings ↗</a>`)}
      <div class="wide row"><button class="btn pri">save</button>${a.oauthSecretSet ? '<button type="button" data-action="oauth-secret-clear" class="btn bad">turn off</button>' : ""}</div>
    </form>
    </details>`;
}

/** Repo picker: everything the GitHub App can reach, with checkboxes for what GHAAR should serve. */
export function renderPicker(avail: Json[] | null, profiles: Json[]): string {
  if (!avail) return "";
  const rows = avail
    .flatMap((i: Json) =>
      (i.entries as Json[]).map((e) => {
        const added = e.targetId !== null;
        const value = `${e.kind}:${e.name}`;
        return `<tr><td><input type="checkbox" name="pick" value="${h(value)}" ${added ? "disabled" : "checked"}></td>
          <td class="hi">${e.kind === "org" ? `${h(e.name)} <span class="tag">whole org</span>` : h(e.name)}</td><td class="dim">${h(i.account)}</td>
          <td>${added ? `<span class="${e.enabled ? "ok" : "dim"}">${e.enabled ? "served" : "disabled"}</span>` : '<span class="dim">not served</span>'}</td></tr>`;
      }),
    )
    .join("");
  return `<form data-form="pick" class="form">
      <div class="wide hi">choose what GHAAR should serve</div>
      <div class="wide">${table(["", "repository / org", "installation", "status"], rows, "the app can't access any repositories yet — use “install / change repo access”")}</div>
      ${field("runner profile", `<select name="profileId">${profiles.map((p) => `<option value="${p.id}">${h(p.name)}${p.isUniversal ? " (universal)" : ""}</option>`).join("")}</select>`)}
      <div class="wide row"><button class="btn pri">add selected</button><button type="button" data-action="picker-close" class="btn">close</button></div>
    </form>`;
}/** Webhook health + public URL form for the connected GitHub App. */
export function renderWebhook(a: Json, now: number): string {
  const w = a.webhook;
  if (!w) return "";
  if (w.error) return `<h2>webhooks</h2><p class="err">couldn't read webhook status: ${h(w.error)}</p>`;
  const general = String(a.settingsUrl).replace(/\/permissions$/, "");
  const rows = (w.deliveries as Json[])
    .map((x) => `<tr><td>${h(x.event)}</td><td class="${x.status >= 200 && x.status < 300 ? "ok" : "err"}">${x.status || "no response"}</td><td class="dim">${ago(x.at, now)}</td></tr>`)
    .join("");
  return `<h2>webhooks <span class="dim">· optional, instant job pickup</span></h2>
    <p class="row">${
      w.healthy
        ? `<span class="ok dot">receiving</span><span class="dim">last delivery ${ago(w.lastAt, now)} · polling relaxed to every ${w.pollSeconds}s</span>`
        : `<span class="warn dot">not receiving</span><span class="dim">polling every ${w.pollSeconds}s instead — fine on a LAN</span>`
    }</p>
    ${w.enabled ? "" : `<p class="warn">this app was created without a webhook. <a href="${h(general)}" target="_blank" rel="noopener">open the app's settings ↗</a>, tick <b>Active</b> under Webhook, enter any URL and save — then set the real public URL below.</p>`}
    ${w.subscribed ? "" : `<p class="warn">this app isn't subscribed to job events. <a href="${h(a.settingsUrl)}" target="_blank" rel="noopener">tick “Workflow job” under subscribe to events ↗</a> and save.</p>`}
    <form data-form="webhook-url" class="form">
      ${field("public url", `<input name="publicUrl" required value="${h(String(w.url).replace(/\/api\/webhooks\/github$/, ""))}" placeholder="https://ghaar.example.com">`, "a URL GitHub can reach, e.g. from <code>cloudflared tunnel --url http://localhost:8080</code> or <code>tailscale funnel 8080</code>. Private repos work; GitHub signs every delivery.")}
      <div class="wide row"><button class="btn pri">save to github</button><button type="button" data-action="webhook-test" class="btn">resend last delivery</button></div>
    </form>
    ${table(["event", "status", "when"], rows, "no deliveries yet")}`;
}const VERIFY_STEPS: [string, string][] = [
  ["waiting", "waiting for a queued job"],
  ["assigned", "runner assigned"],
  ["running", "job running"],
  ["succeeded", "job succeeded"],
];

/** "Verify setup" panel: workflow to paste and a live checklist of the first job. */
export function renderVerify(name: string, v: Json | null): string {
  if (!v) return `<p class="note">loading…</p>`;
  const reached = v.state === "failed" ? 3 : VERIFY_STEPS.findIndex(([s]) => s === v.state);
  const steps = VERIFY_STEPS.map(([s, label], i) => {
    if (v.state === "failed" && s === "succeeded") return `<li class="err">✖ job failed${v.job ? ` — see history #${v.job.id}` : ""}</li>`;
    const mark = i < reached || (i === reached && s === "succeeded") ? '<span class="ok">✔</span>' : i === reached ? '<span class="warn">…</span>' : '<span class="dim">○</span>';
    return `<li>${mark} ${label}${s === "assigned" && v.runner ? ` <span class="dim">${h(v.runner)}</span>` : ""}</li>`;
  }).join("");
  return `<div class="form" data-verify>
      <div class="wide hi">verify ${h(name)}</div>
      <div class="wide"><span class="dim">1. add this file to the repo as <code>.github/workflows/ghaar-check.yml</code>, 2. run it from the Actions tab (workflow_dispatch).</span>
        <pre class="logs" style="height:auto">${h(v.yaml)}</pre></div>
      <ul class="wide" style="list-style:none;padding:0;margin:0">${steps}</ul>
      <div class="wide row"><button type="button" data-action="verify-close" class="btn">close</button></div>
    </div>`;
}export function renderTargets(targets: Json[], profiles: Json[], creds: Json[], editing: Json | null, testResult: string, app: Json | null = null, picker: Json[] | null = null, verify: Json | null = null, rates: Json[] = []): string {
  const t = editing ?? {};
  const profName = (id: number) => profiles.find((p) => p.id === id)?.name ?? "?";
  const credName = (id: number | null) => creds.find((c) => c.id === id)?.name ?? null;
  const rows = targets
    .map(
      (x) => `<tr><td class="hi">${h(x.name)} <span class="tag">${x.kind}</span>${x.forkPolicy && x.forkPolicy !== "block" ? ` <span class="tag warn">forks: ${x.forkPolicy}</span>` : ""}${x.acceptUnlabelled ? ' <span class="tag">any labels</span>' : ""}${x.labelAliases?.length ? ` <span class="tag">+${h(x.labelAliases.join(", "))}</span>` : ""}${x.dailyMinutes ? ` <span class="tag${x.usedMinutesToday >= x.dailyMinutes ? " warn" : ""}" title="runner-minutes used today (UTC) / daily quota">${x.usedMinutesToday ?? 0}/${x.dailyMinutes} min${x.usedMinutesToday >= x.dailyMinutes ? " · over quota" : ""}</span>` : ""}${x.disabledReason ? `<div class="warn">${h(x.disabledReason)}</div>` : ""}${x.error ? `<div class="err">${h(x.error)}</div>` : ""}</td>
      <td>${h(profName(x.profileId))}</td><td>${credName(x.credentialId) ? h(credName(x.credentialId)!) : DASH}</td><td class="r">${x.active ?? 0}/${x.maxConcurrency}</td><td class="r">${x.minWarm}</td>
      <td>${x.enabled ? '<span class="ok">enabled</span>' : '<span class="dim">disabled</span>'}${scanTag(x.scan)}</td>
      <td class="r"><span class="row" style="justify-content:flex-end"><button data-action="target-verify" data-id="${x.id}" class="btn">verify</button><button data-action="target-scan" data-id="${x.id}" class="btn" title="workflow risk scan">scan</button><button data-action="target-toggle" data-id="${x.id}" class="btn">${x.enabled ? "disable" : "enable"}</button><button data-action="target-edit" data-id="${x.id}" class="btn">edit</button><button data-action="target-delete" data-id="${x.id}" class="btn bad">delete</button></span></td></tr>`,
    )
    .join("");
  const form = `<form data-form="target" data-id="${t.id ?? ""}" class="form">
    <div class="wide hi">${t.id ? `edit target: ${h(t.name)}` : "add repository or organization manually"}</div>
    ${field("type", `<select name="kind"><option value="repo" ${t.kind === "org" ? "" : "selected"}>repository (owner/repo)</option><option value="org" ${t.kind === "org" ? "selected" : ""}>organization</option></select>`)}
    ${field("name", `<input name="name" required value="${h(t.name ?? "")}" placeholder="owner/repo or org">`)}
    ${field("runner profile", `<select name="profileId">${profiles.map((p) => `<option value="${p.id}" ${t.profileId === p.id ? "selected" : ""}>${h(p.name)}${p.isUniversal ? " (universal)" : ""}</option>`).join("")}</select>`)}
    ${field("credential", `<select name="credentialId"><option value="">— new PAT below —</option>${creds.map((c) => `<option value="${c.id}" ${t.credentialId === c.id ? "selected" : ""}>${h(c.name)}</option>`).join("")}</select>`)}
    ${field("github pat", `<input name="token" type="text" class="secret" autocomplete="off" spellcheck="false" placeholder="${t.id ? "blank = keep" : "ghp_… / github_pat_…"}">`, "stored encrypted, never shown again")}
    ${field("credential name", `<input name="credentialName" placeholder="defaults to target name">`)}
    ${field("max concurrency", `<input name="maxConcurrency" type="number" min="1" value="${t.maxConcurrency ?? 2}">`, "jobs at once for this target; the controller (GLOBAL_MAX_RUNNERS) and each node's max runners still apply")}
    <details class="wide" data-advanced><summary>advanced — warm runners, quotas, nodes, labels, forks</summary><div class="form">
    ${field("MIN_WARM_RUNNERS", `<input name="minWarm" type="number" min="0" value="${t.minWarm ?? 0}">`)}
    ${field("daily runner-minutes", `<input name="dailyMinutes" type="number" min="0" value="${t.dailyMinutes ?? 0}">`, "0 = unlimited; over quota, jobs wait until the next UTC day")}
    ${field("prefer nodes", `<input name="preferNodes" value="${h(csv(t.preferNodes))}" placeholder="gpu-box">`, "node names (local = this controller) used first while they have room")}
    ${field("avoid nodes", `<input name="avoidNodes" value="${h(csv(t.avoidNodes))}" placeholder="local">`, "node names this target's runners never use")}
    ${field("also advertise labels", `<input name="labelAliases" value="${h(Array.isArray(t.labelAliases) ? t.labelAliases.join(", ") : (t.labelAliases ?? ""))}" placeholder="gpu, ubuntu-latest">`, "added to this target's runners; hosted-style labels like ubuntu-latest compete with GitHub-hosted runners")}
    ${field("priority branches", `<input name="priorityBranches" value="${h(Array.isArray(t.priorityBranches) ? t.priorityBranches.join(", ") : (t.priorityBranches ?? "main, master, release/*"))}" placeholder="main, release/*">`, "when runners are scarce, non-PR jobs on these branches go first; * matches anything")}
    <label class="check"><input type="checkbox" name="acceptUnlabelled" ${t.acceptUnlabelled ? "checked" : ""}> also run jobs without self-hosted-autoscale (e.g. runs-on: [self-hosted, linux])</label>
    ${field("fork pull requests", `<select name="forkPolicy">${[["block", "block (recommended)"], ["allow", "allow — runs untrusted code with docker access"], ["profile", "run on a separate profile"]].map(([v, l]) => `<option value="${v}" ${(t.forkPolicy ?? "block") === v ? "selected" : ""}>${l}</option>`).join("")}</select>`, "jobs from PRs opened from forks")}
    ${field("fork profile", `<select name="forkProfileId"><option value="">—</option>${profiles.map((p) => `<option value="${p.id}" ${t.forkProfileId === p.id ? "selected" : ""}>${h(p.name)}${p.isolated ? " (isolated)" : ""}</option>`).join("")}</select>`, "used when fork PRs run on a separate profile; pick an isolated one with the same labels")}
    </div></details>
    <label class="check"><input type="checkbox" name="enabled" ${t.enabled === false ? "" : "checked"}> enabled</label>
    <div class="wide row"><button class="btn pri">save</button>
      <button type="button" data-action="test-token" class="btn">test token</button>
      ${t.id ? `<button type="button" data-action="target-cancel" class="btn">cancel</button>` : ""}
      ${testResult ? `<span data-test-result class="${testResult.startsWith("✔") ? "ok" : "err"}">${h(testResult)}</span>` : ""}</div>
  </form>`;
  const credRows = creds
    .map((c) => `<tr><td class="hi">${h(c.name)}</td><td>${c.kind === "app" ? "github app" : "pat"}</td><td data-quota="${c.id}">${quotaText(rates.find((r: Json) => r.credentialId === c.id))}</td><td class="r"><button data-action="cred-delete" data-id="${c.id}" class="btn bad">delete</button></td></tr>`)
    .join("");
  const verifying = verify && targets.find((x) => x.id === verify.targetId);
  return `<h2>targets</h2>${table(["target", "profile", "credential", ">active", ">warm", "status", ""], rows, "no targets yet — connect github below, or add one with a token")}
    ${verifying ? renderVerify(verifying.name, verify.data) : ""}
    <h2>github app</h2>${renderGitHubApp(app)}${renderPicker(picker, profiles)}
    <details data-manual ${t.id ? "open" : ""}><summary>${t.id ? `edit ${h(t.name)}` : "add with a personal access token"}</summary>${form}</details>
    <details data-creds><summary>saved credentials (${creds.length})</summary>${table(["name", "kind", "github api quota", ""], credRows, "none")}</details>`;
}

const STATUS_CLASS: Record<string, string> = { succeeded: "ok", failed: "err", timeout: "warn", cancelled: "dim", infra: "warn" };

/** Flaky jobs (#41): failed and passed on the same commit. Needs workflow_job webhooks. */
export function renderFlaky(rows: Json[] | null): string {
  if (!rows) return "";
  const body = rows
    .map((f) => `<tr><td class="hi">${h(f.repo)}</td><td>${h(f.workflow)}</td><td>${h(f.job)}</td><td class="r warn">${f.commits}</td><td class="dim">${h(String(f.lastSha).slice(0, 7))} · ${new Date(f.lastAt).toLocaleString()}</td></tr>`)
    .join("");
  return `<h2>flaky jobs <span class="dim">· failed and passed on the same commit, last 90 days (from webhooks)</span></h2>
    ${table(["repo", "workflow", "job", ">commits", "last"], body, "none seen — needs the GitHub webhook (workflow_job events)")}`;
}

/** Steps that got slower (#40): last week's median vs the four weeks before. Needs workflow_job webhooks. */
export function renderSlowSteps(rows: Json[] | null): string {
  if (!rows) return "";
  const body = rows
    .map((s) => `<tr><td class="hi">${h(s.repo)}</td><td>${h(s.workflow)} › ${h(s.job)}</td><td>${h(s.step)}</td><td class="r">${formatDuration(Math.round(s.baseline))} → <span class="warn">${formatDuration(Math.round(s.recent))}</span></td><td class="r warn">+${Math.round(s.change * 100)}%</td></tr>`)
    .join("");
  return `<h2>slower steps <span class="dim">· last 7 days vs the 4 weeks before, ≥30% and ≥10s slower (from webhooks)</span></h2>
    ${table(["repo", "job", "step", ">median", ">change"], body, "no slowdowns")}`;
}

/** Usage report (#43): runner-minutes per target and the GitHub-hosted equivalent. */
export function renderUsage(u: Json | null): string {
  if (!u) return "";
  const usd = (n: number) => `$${n.toFixed(2)}`;
  const rows = (u.totals as Json[])
    .map((t) => `<tr><td class="hi">${h(t.target)}</td><td class="r">${t.jobs}</td><td class="r">${t.minutes}</td><td class="r">${usd(t.hostedCost)}</td></tr>`)
    .join("");
  const total = u.totals.length ? `<tr><td class="dim">total</td><td class="r">${u.total.jobs}</td><td class="r">${u.total.minutes}</td><td class="r ok">${usd(u.total.hostedCost)}</td></tr>` : "";
  return `<h2>usage · last ${u.days} days <a class="btn" href="/api/usage.csv?days=${u.days}" download>csv</a></h2>
    ${table(["target", ">jobs", ">runner-minutes", `>hosted equivalent @ $${u.pricePerMinute}/min`], rows + total, "no finished jobs yet")}`;
}

/** Workflow risk scan summary for a target (#63): counts by severity; details expand below the table. */
export function scanTag(s: Json | null | undefined): string {
  if (!s) return ' <span class="dim" data-scan>· not scanned yet</span>';
  if (s.error) return ` <span class="warn" data-scan title="${h(s.error)}">· scan failed</span>`;
  if (!s.findings.length) return ' <span class="ok" data-scan>· workflows ok</span>';
  const by = (sev: string) => (s.findings as Json[]).filter((f) => f.severity === sev).length;
  const parts = [["high", "err"], ["medium", "warn"], ["low", "dim"]].filter(([sev]) => by(sev!) > 0).map(([sev, cls]) => `<span class="${cls}">${by(sev!)} ${sev}</span>`);
  return ` <button data-action="scan-open" data-scan class="tab" title="workflow risk findings">· ${parts.join(" · ")}</button>`;
}

/** The open target's findings, if any. */
export function renderScanFor(targets: Json[], open: number | null): string {
  const t = targets.find((x) => x.id === open);
  return t ? renderScan(t.name, t.scan ?? null) : "";
}

/** The findings of one target's scan, with file:line and how to fix each (#63). */
export function renderScan(name: string, s: Json | null): string {
  if (!s?.findings?.length) return "";
  const rows = (s.findings as Json[])
    .map((f) => `<tr><td class="${f.severity === "high" ? "err" : f.severity === "medium" ? "warn" : "dim"}">${h(f.severity)}</td><td class="hi">${h(f.repo)} ${h(f.file)}:${f.line}</td><td>${h(f.message)}<div class="dim">fix: ${h(f.fix)}</div></td></tr>`)
    .join("");
  return `<section data-scan-findings><h2>workflow risk · ${h(name)} <span class="dim">· scanned ${new Date(s.at).toLocaleString()}</span> <button data-action="scan-close" class="btn">close</button></h2>${table(["", "where", "finding"], rows, "")}</section>`;
}

/** "4 210 / 5 000 left · resets 11:00" for a credential, with back-off and projected exhaustion (#68). */
export function quotaText(r: Json | undefined, now = Date.now()): string {
  if (!r || r.remaining === null) return '<span class="dim">not used yet</span>';
  const pct = r.limit ? (r.remaining / r.limit) * 100 : 100;
  const hhmm = (t: number) => new Date(t).toISOString().slice(11, 16);
  return [
    `<span class="${pct < 5 ? "err" : pct < 20 ? "warn" : "ok"}">${r.remaining} / ${r.limit} left</span>`,
    ...(r.resetAt ? [`<span class="dim">resets ${hhmm(r.resetAt)} UTC</span>`] : []),
    ...(r.blockedUntil && r.blockedUntil > now ? [`<span class="err">rate-limited until ${hhmm(r.blockedUntil)}</span>`] : []),
    ...(r.exhaustAt ? [`<span class="warn">runs out ~${hhmm(r.exhaustAt)} at this pace</span>`] : []),
  ].join(" · ");
}

/** A warning tag when the post-job cleanup check had to remove something or refused a cache commit (#62). */
export function cleanupTag(c: Json | null | undefined): string {
  if (!c || (c.ok !== false && !c.commitRefused)) return "";
  const left = Object.entries((c.leftover ?? {}) as Record<string, number>).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${k}`);
  const why = [...(left.length ? [`left behind: ${left.join(", ")} (removed)`] : []), ...(c.commitRefused ? [`cache not saved: ${(c.commitRefused as string[]).join(", ")}`] : [])].join("; ");
  return ` <span class="tag warn" data-cleanup title="${h(why)}">cleanup</span>`;
}

const PHASES: [string, string, string][] = [
  ["queue", "queued", "no free runner: raise the target's max concurrency or keep warm standby runners"],
  ["container", "container start", "starting the container is slow: see the storage check on the dashboard, or keep warm standby runners"],
  ["boot", "runner boot", "the runner took long to come up: check the image and RUNNER_ENTRYPOINT"],
  ["assign", "GitHub assignment", "GitHub took a while to hand over the job"],
];

/** Start-latency breakdown for one job (#86): a stacked bar and the dominant phase with a hint. */
export function phasesLine(p: Json | null | undefined): string {
  if (!p) return "";
  const known = PHASES.filter(([k]) => p[k] !== null && p[k] !== undefined);
  const total = known.reduce((n, [k]) => n + p[k], 0);
  if (!known.length) return "";
  const segs = known.map(([k, label]) => `<span class="phase phase-${k}" style="flex:${Math.max(p[k], total ? 0 : 1)}" title="${label}: ${formatDuration(p[k])}"></span>`).join("");
  const [k, label, hint] = known.reduce((a, b) => (p[b[0]] > p[a[0]] ? b : a));
  const legend = known.map(([key, l]) => `${l} ${formatDuration(p[key])}`).join(" · ");
  return `<div data-phases><div class="phases">${segs}</div><p class="dim">${legend}${total >= 10 && p[k] / total >= 0.5 ? ` — mostly ${label}: ${hint}` : ""}</p></div>`;
}

/** p50/p95 of each start phase over the jobs of the last day (#86). */
export function phaseSummary(jobs: Json[], now: number): string {
  const recent = jobs.filter((j) => j.phases && now - j.finishedAt < 86_400_000);
  if (!recent.length) return "";
  const pct = (v: number[], q: number) => v.sort((a, b) => a - b)[Math.min(v.length - 1, Math.ceil(q * v.length) - 1)]!;
  const cells = PHASES.map(([k, label]) => {
    const v = recent.map((j) => j.phases[k]).filter((x: unknown) => typeof x === "number");
    return v.length ? `${label} p50 ${formatDuration(pct(v, 0.5))} / p95 ${formatDuration(pct(v, 0.95))}` : "";
  }).filter(Boolean);
  return `<p class="dim" data-phase-summary>start latency, last 24 h (${recent.length} jobs): ${cells.join(" · ")}</p>`;
}

const REC_CLASS: Record<string, string> = { undersized: "err", oversized: "warn", "set-limits": "dim" };

/** Right-sizing (#54): per repo + job, from the p95 of at least 5 measured runs. */
export function renderRecommendations(recs: Json[]): string {
  if (!recs.length) return "";
  const rows = recs.map((r) => `<tr><td class="hi">${h(r.target)} › ${h(r.job)}</td><td><span class="${REC_CLASS[r.kind]}">${h(r.kind)}</span></td><td class="r">${r.runs}</td><td>${h(r.message)}</td></tr>`).join("");
  return `<h2>right-sizing <span class="dim">· p95 of the last runs (min. 5)</span></h2>${table(["job", "", ">runs", "recommendation"], rows, "")}`;
}

/** Notification delivery log with per-kind mute buttons (#88). */
export function renderAlertLog(a: Json | null, now: number): string {
  if (!a) return "";
  const muted = Object.entries(a.mutes as Record<string, number>).map(([k, until]) => `<span class="tag">${h(k)} muted · ${formatDuration(Math.round((until - now) / 1000))} left</span>`).join(" ");
  const rows = (a.log as Json[])
    .map((d) => {
      const kind = d.title.split(":")[0].trim();
      const where = d.note && d.channels.length === 0 ? `<span class="dim">${h(d.note)}</span>` : `${d.channels === "all" ? "all channels" : h(d.channels.join(", "))}${d.note ? ` <span class="dim">· ${h(d.note)}</span>` : ""}`;
      return `<tr><td class="dim">${ago(d.at, now)}</td><td class="hi">${h(d.title)}</td><td>${h(d.severity)}</td><td>${where}${d.errors.length ? ` <span class="err">${h(d.errors.join("; "))}</span>` : ""}</td>
        <td class="r"><button data-action="alert-mute" data-kind="${h(kind)}" data-minutes="60" class="btn" title="mute this kind of alert for an hour (errors still get through)">mute 1h</button></td></tr>`;
    })
    .join("");
  return `<h2>notifications <span class="dim">· routing: ALERT_ROUTES, quiet hours: ALERT_QUIET_HOURS</span></h2>${muted ? `<p class="row">${muted}</p>` : ""}${table(["when", "alert", "severity", "delivered to", ""], rows, "nothing sent yet")}`;
}

/** Requested vs measured peak for a job (#92). */
export function resourcesLine(r: Json | null | undefined): string {
  if (!r) return "";
  const gb = (mb: number | null | undefined) => (mb == null ? "?" : `${(mb / 1024).toFixed(1)} GB`);
  const req = r.reqCpu !== undefined ? `requested ${r.reqCpu} CPU / ${gb(r.reqMemMb)} · ` : "";
  return `<p class="dim" data-resources>${req}peak ${r.peakCpu ?? "?"} CPU / ${gb(r.peakMemMb)}${r.reason ? ` <span title="${h(r.reason)}">(${h(r.reason)})</span>` : ""}</p>`;
}

export function renderJobs(jobs: Json[], detail: Json | null): string {
  const rows = jobs
    .map(
      (j) => `<tr class="click" data-action="job-open" data-id="${j.id}">
      <td class="hi">${h(j.target)}</td><td>${h(j.jobName)}</td><td>${h(j.profile)}</td><td class="r">${formatDuration(j.durationSec)}</td>
      <td class="${STATUS_CLASS[j.status] ?? ""}">${j.status}${cleanupTag(j.cleanup)}</td><td class="dim">${new Date(j.finishedAt).toLocaleString()}</td></tr>`,
    )
    .join("");
  const detailHtml = detail
    ? `<h2>${h(detail.jobName)} · ${h(detail.target)} <button data-action="job-close" class="btn">close</button></h2>${phasesLine(detail.phases)}${resourcesLine(detail.resources)}
       <div data-job-log class="logs">${detail.log
         .split("\n")
         .map((l: string) => `<div class="log-${classifyLine(l)}">${h(l)}</div>`)
         .join("")}</div>`
    : "";
  return `${detailHtml}<h2>job history</h2>${phaseSummary(jobs, Date.now())}${table(["repo", "job", "profile", ">duration", "status", "finished"], rows, "no jobs yet")}`;
}

/** LAN actions/cache server stats (#21). */
export function renderActionsCache(a: Json | null | undefined): string {
  if (!a) return "";
  if (!a.enabled) return `<h2>actions/cache</h2><p class="dim" data-actions-cache>using GitHub's cache · set LOCAL_CACHE_URL in Settings to serve it from this controller</p>`;
  const lookups = a.hits + a.misses;
  return `<h2>actions/cache · LAN server</h2><p data-actions-cache>${a.entries} entries · ${formatBytes(a.bytes)} of ${formatBytes(a.maxBytes)} · ${lookups ? `${Math.round((a.hits / lookups) * 100)}% hit rate (${a.hits}/${lookups})` : "no lookups yet"}</p>`;
}

export function renderCache(c: Json, now: number): string {
  const rows = c.images
    .map(
      (i: Json) => `<tr><td class="hi">${h(i.ref)}${i.profile ? ` <span class="dim">· ${h(i.profile.name)}</span>` : ""}<div class="dim" data-cache-source>${i.prewarm?.steps ? `pre-warmed: ${i.prewarm.steps} setup step(s) · ${h(i.prewarm.state)}` : "committed after a job"} · last used ${i.lastUsedAt ? ago(i.lastUsedAt, now) : "not yet"}</div></td><td class="r">${h(i.size)}</td><td>${ago(i.createdAt, now)}</td>
      <td class="${i.expiresAt < now ? "warn" : ""}">${i.expiresAt < now ? "expired" : `${formatDuration(Math.round((i.expiresAt - now) / 1000))} left`}</td>
      <td class="r"><span class="row" style="justify-content:flex-end">${i.profile?.prewarmable ? `<button data-action="profile-prewarm" data-id="${i.profile.id}" class="btn">rebuild</button>` : ""}<button data-action="cache-clear-image" data-ref="${h(i.ref)}" class="btn bad">clear</button></span></td></tr>`,
    )
    .join("");
  const disk = Object.entries(c.disk as Record<string, number>)
    .map(([k, v]) => `<tr><td class="hi">.cache/${h(k)}</td><td class="r">${formatBytes(v)}</td></tr>`)
    .join("");
  return `<h2>cached images <span class="dim">· ttl ${c.ttlDays}d</span></h2>${table(["image", ">size", "age", "ttl", ""], rows, "no cached images")}
    <h2>shared host caches</h2>${table(["dir", ">size"], disk, "none")}
    ${renderActionsCache(c.actionsCache)}
    <p class="row"><button data-action="cache-clear-disk" class="btn">clear disk caches</button><button data-action="cache-clear-all" class="btn bad">clear all caches</button></p>`;
}

const CHECK_MARK: Record<string, string> = { ok: '<span class="ok">✔</span>', warn: '<span class="warn">!</span>', fail: '<span class="err">✖</span>' };

/** Preflight checks table (Settings → doctor). */
export function renderDoctor(checks: Json[] | null): string {
  const rows = (checks ?? [])
    .map((c) => `<tr><td>${CHECK_MARK[c.status] ?? ""} ${h(c.name)}</td><td>${h(c.detail)}</td><td class="dim">${c.fix ? h(c.fix) : ""}</td></tr>`)
    .join("");
  return `<h2>doctor</h2><p class="row"><button data-action="doctor" class="btn">${checks ? "run again" : "run checks"}</button></p>${checks ? table(["check", "result", "fix"], rows, "no checks") : ""}`;
}

/** Settings page, generated from the settings schema: editable fields, then env-only values. */
/** Audit log (Settings): who changed what, newest first. */
export function renderAudit(entries: Json[] | null): string {
  const rows = (entries ?? [])
    .map((e) => `<tr><td class="dim">${new Date(e.at).toLocaleString()}</td><td class="hi">${h(e.action)}</td><td class="${e.status < 400 ? "ok" : "err"}">${e.status}</td><td>${h(e.actor)}</td><td class="dim">${h(e.ip)}</td><td class="dim">${h(e.detail)}</td></tr>`)
    .join("");
  return `<h2>audit log</h2><p class="row"><button data-action="audit" class="btn">${entries ? "refresh" : "show"}</button>${entries ? ' <a class="btn" href="/api/audit?limit=5000" download="ghaar-audit.json">export json</a>' : ""}</p>${entries ? table(["when", "action", "status", "actor", "ip", "details"], rows, "nothing recorded yet") : ""}`;
}
/** Remote nodes (#15): status and inventory, add (shows the join command once), edit, rotate, remove. */
export function renderNodes(data: Json, editing: Json | null, join: Json | null, now: number): string {
  const local = data.local;
  const status = (n: Json) =>
    n.online ? '<span class="ok dot">online</span>' : n.joinPending && !n.lastSeenAt ? '<span class="warn dot">waiting to join</span>' : !n.enabled ? '<span class="dim dot">disabled</span>' : '<span class="err dot">offline</span>';
  const inv = (n: Json) => (n.inventory ? `${h(n.inventory.arch)} · ${n.inventory.cpus} CPU · ${formatBytes(n.inventory.memBytes)} · ${formatBytes(n.inventory.diskFreeBytes)} free${gpuText(n.inventory.gpus)}` : DASH);
  const rows = (data.nodes as Json[])
    .map(
      (n) => `<tr><td class="hi">${h(n.name)}</td><td>${status(n)}</td><td>${inv(n)}</td><td class="r" data-node-capacity="${h(n.name)}">${capBar(n.runners, n.maxRunners)}</td><td data-node-standby="${h(n.name)}">${standbyText(n.standby)}</td><td class="r dim" data-cold-start="${h(n.name)}">${n.coldStartSec == null ? DASH : `${n.coldStartSec}s`}</td>
      <td>${((n.effectiveLabels ?? n.labels) as string[]).map((l: string) => `<span class="tag">${h(l)}</span>`).join(" ") || DASH}</td><td class="dim">${n.version ? h(n.version) : DASH} · ${ago(n.lastSeenAt, now)}</td>
      <td class="r"><span class="row" style="justify-content:flex-end"><button data-action="node-edit" data-id="${n.id}" class="btn">edit</button><button data-action="node-rejoin" data-id="${n.id}" class="btn">new join token</button><button data-action="node-delete" data-id="${n.id}" class="btn bad">remove</button></span></td></tr>`,
    )
    .join("");
  const e = editing ?? {};
  const form = `<form data-form="node" data-id="${e.id ?? ""}" class="form">
    <div class="wide hi">${e.id ? `edit node: ${h(e.name)}` : "add a node"}</div>
    ${e.id ? "" : field("name", '<input name="name" required pattern="[a-z0-9][a-z0-9-]*" placeholder="gpu-box">', "lowercase letters, digits and -")}
    ${field("labels", `<input name="labels" value="${h((e.labels ?? []).join(", "))}" placeholder="gpu, cuda">`, "added to runners on this node; its arch (x64/arm64) is added automatically")}
    ${field("max runners", `<input name="maxRunners" type="number" min="1" value="${e.maxRunners ?? 2}">`, "runners (active + standby) this node takes at once")}
    ${e.id ? field("warm standby", `<input name="standby" value="${h(Object.entries(e.standby ?? {}).map(([k, v]) => `${k}=${v}`).join(", "))}" placeholder="none (on demand)">`, "profile=count, e.g. universal=1; blank = runners start only when a job is placed here") : ""}
    ${e.id ? `<label class="check"><input type="checkbox" name="enabled" ${e.enabled === false ? "" : "checked"}> enabled</label>` : ""}
    ${e.id ? `<label class="check" title="a node with an NVIDIA/AMD GPU advertises gpu and gpu-<vendor>"><input type="checkbox" name="gpuLabels" ${e.gpuLabels === false ? "" : "checked"}> automatic gpu labels</label>` : ""}
    <div class="wide row"><button class="btn pri">${e.id ? "save" : "add node"}</button>${e.id ? '<button type="button" data-action="node-cancel" class="btn">cancel</button>' : ""}</div>
  </form>`;
  const joinBox = join
    ? `<div class="flash" data-join>Run this on the new machine (Docker required). The token works once, for 24 hours:<pre class="logs" style="height:auto">${h(join.joinCommand)}</pre>
      <span class="dim">Runner containers use this machine's /srv/ghaar-agent and /tmp/ghaar. Add <code>-e GHAAR_AGENT_ALLOWED_FLAGS=--device,--gpus</code> if profiles need extra docker flags here.</span>
      <button data-action="node-cancel" class="btn">done</button></div>`
    : "";
  return `<h2>this controller</h2>
    <p>${capBar(local.runners, local.max)} runners${local.coldStartSec == null ? "" : ` · cold start ${local.coldStartSec}s`} · <span class="tag">${local.labels.map(h).join("</span> <span class=\"tag\">")}</span> <span class="dim">· capacity is GLOBAL_MAX_RUNNERS; standby runners live here</span></p>
    <h2>remote nodes <span class="dim">· machines running <code>ghaar agent</code>; runners start there on demand</span></h2>
    ${joinBox}
    ${table(["node", "status", "machine", ">runners", "standby", ">cold start", "labels", "version · seen", ""], rows, "no remote nodes yet — add one below")}
    ${form}`;
}

/** API tokens for the `ghaar` CLI and scripts (#48). A new token is shown once. */
export function renderTokens(tokens: Json[], created: Json | null): string {
  const rows = tokens
    .map((t) => `<tr><td class="hi">${h(t.name)}</td><td class="dim">${new Date(t.createdAt).toLocaleString()}</td><td class="dim">${t.lastUsedAt ? new Date(t.lastUsedAt).toLocaleString() : "never"}</td><td class="r"><button data-action="token-revoke" data-id="${t.id}" class="btn bad">revoke</button></td></tr>`)
    .join("");
  return `<h2>api tokens <span class="dim">· for the ghaar CLI and scripts (Authorization: Bearer …)</span></h2>
  ${created ? `<div class="flash" data-new-token>token <span class="hi">${h(created.name)}</span> — copy it now, it is not shown again:<br><code class="hi">${h(created.token)}</code><br><span class="dim">GHAAR_URL=&lt;this server&gt; GHAAR_TOKEN=${h(created.token)} ghaar status</span></div>` : ""}
  <form data-form="token" class="row"><input name="name" required placeholder="name, e.g. laptop" style="max-width:240px"><button class="btn pri">create token</button></form>
  ${table(["name", "created", "last used", ""], rows, "no tokens")}`;
}

/** Export/import profiles, targets and settings as YAML (#49). */
export function renderConfigIO(result: Json | null, text = ""): string {
  const changes = (result?.changes ?? []) as Json[];
  const summary = !result
    ? ""
    : changes.length
      ? `<div data-config-result class="${result.dryRun ? "warn" : "ok"}">${result.dryRun ? "would change" : "applied"}: ${changes.map((c) => `${c.action} ${c.kind} <span class="hi">${h(c.name)}</span>`).join(" · ")}</div>`
      : `<div data-config-result class="ok">no changes</div>`;
  return `<h2>config as code</h2>
  <p class="dim">Profiles, targets and settings as YAML, to keep in git. Secrets are never exported: credentials are referenced by name and must exist before importing. Import never deletes.</p>
  <p class="row"><a class="btn" href="/api/config/export" download="ghaar-config.yaml">export yaml</a></p>
  <form data-form="config-import" class="form">
    <textarea data-config-yaml class="wide" rows="8" spellcheck="false" placeholder="paste an exported ghaar-config.yaml">${h(text)}</textarea>
    <div class="wide row"><button type="button" data-action="config-dry" class="btn">dry run</button><button class="btn pri">import</button></div>
  </form>${summary}`;
}

/** Topic for a setting key, so the settings page reads in sections instead of one long form. */
export function settingGroup(key: string): string {
  if (/^(globalMax|minStandby|maxJob|sizedLabels|prepull|priority)/i.test(key)) return "runners & capacity";
  if (/(discord|slack|ntfy|alert|slo|Slo)/i.test(key)) return "alerts";
  if (/^(disk|maintenance)/i.test(key)) return "disk & maintenance";
  if (/(cache|Cache)/.test(key)) return "caching";
  if (/(github|webhook|poll|autoAdd|rate|publicBadge)/i.test(key)) return "github";
  return "other";
}

export function renderSettings(schema: Json[]): string {
  const src = (d: Json) => `<span class="tag" title="where this value comes from">${h(d.source)}</span>`;
  const input = (d: Json) => {
    if (d.type === "bool") return `<label class="check"><input type="checkbox" name="${d.key}" ${d.value ? "checked" : ""}> ${h(d.env)} ${src(d)}</label>`;
    const attrs =
      d.type === "int"
        ? `type="number" min="${d.min ?? 0}"`
        : "";
    if (d.type === "secret") {
      // Never sent to the browser; blank keeps the current value.
      return field(`${h(d.env)} ${src(d)}`, `<input name="${d.key}" type="text" class="secret" autocomplete="off" spellcheck="false" value="" placeholder="${d.value ? "set — leave blank to keep" : "not set"}">`, d.hint ? h(d.hint) : "");
    }
    return field(`${h(d.env)} ${src(d)}`, `<input name="${d.key}" ${attrs} value="${h(String(d.value ?? ""))}"${d.placeholder ? ` placeholder="${h(d.placeholder)}"` : ""}>`, d.hint ? h(d.hint) : "");
  };
  const editable = schema.filter((d) => d.editable);
  const groups = new Map<string, Json[]>();
  for (const d of editable) groups.set(settingGroup(d.key), [...(groups.get(settingGroup(d.key)) ?? []), d]);
  const fixed = schema
    .filter((d) => !d.editable)
    .map((d) => `<tr><td class="hi">${h(d.env)}</td><td>${d.value === "" || d.value === undefined || d.value === null ? '<span class="dim">unset</span>' : h(String(d.value))}</td><td>${src(d)}</td><td class="dim">${d.hint ? h(d.hint) : ""}</td></tr>`)
    .join("");
  return `<h2>settings</h2><p class="row"><input data-settings-search type="search" placeholder="search settings ( / )" aria-label="search settings"></p><form data-form="settings" class="form">
    ${[...groups].map(([g, ds]) => `<div class="wide hi" data-group>${g}</div>${ds.map((d) => `<div class="wide-sub" data-setting="${h(`${d.env} ${d.key} ${d.hint ?? ""}`.toLowerCase())}">${input(d)}</div>`).join("")}`).join("\n    ")}
    <div class="wide row"><button class="btn pri">save</button>${["discord", "slack", "ntfy"].map((ch) => `<button type="button" data-action="test-alert" data-channel="${ch}" class="btn">test ${ch}</button>`).join("")}</div>
  </form>
  <h2>from the environment <span class="dim">· restart to change</span></h2>${table(["variable", "value", "source", ""], fixed, "none")}`;
}

/** True while the first-run wizard still has something to do and wasn't skipped. */
export function setupIncomplete(s: Json | null): boolean {
  return !!s && !s.dismissed && !s.verified;
}

/** First-run wizard: connect GitHub → choose repositories → verify, reusing the panels from repos & orgs. */
export function renderSetup(s: Json | null, app: Json | null, targets: Json[], profiles: Json[], picker: Json[] | null, verify: Json | null): string {
  if (!s) return `<p class="note">loading…</p>`;
  const step = (n: number, done: boolean, title: string, body: string) =>
    `<section class="wizard-step"><h2>${done ? '<span class="ok">✔</span>' : `<span class="warn">${n}</span>`} ${title}</h2>${done ? "" : body}</section>`;
  const verifying = verify && targets.find((t) => t.id === verify.targetId);
  return `<p class="note">${s.verified ? "setup complete — runners are working." : "three steps to your first job on a GHAAR runner."} <button data-action="setup-dismiss" class="tab">${s.verified ? "close" : "skip setup"}</button></p>
    ${step(1, true, "admin password", "")}
    ${step(2, s.github, `connect github${s.github && app?.slug ? ` <span class="dim">· app ${h(app.slug)}</span>` : ""}`, `${renderGitHubApp(app)}<p class="note">prefer a personal access token? add a target on the <button data-action="tab" data-tab="targets" class="tab">repos &amp; orgs</button> tab instead.</p>`)}
    ${step(3, s.targets > 0, `choose repositories${s.targets ? ` <span class="dim">· ${s.targets} target(s)</span>` : ""}`, !s.github ? `<p class="note">connect github first.</p>` : picker ? renderPicker(picker, profiles) : `<p class="row"><button data-action="app-pick" class="btn pri">choose repositories</button></p>`)}
    ${step(4, s.verified, "verify", `${targets.map((t) => `<p class="row"><span class="hi">${h(t.name)}</span><button data-action="target-verify" data-id="${t.id}" class="btn">verify</button></p>`).join("")}${verifying ? renderVerify(verifying.name, verify.data) : ""}`)}`;
}export function formData(form: HTMLFormElement): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (const el of Array.from(form.elements) as HTMLInputElement[]) {
    if (!el.name) continue;
    out[el.name] = el.type === "checkbox" ? el.checked : el.value;
  }
  return out;
}

/** Parses the post-install redirect hash into a tab + flash message. */
export function parseHash(hash: string): { tab: Tab; flash: string; pick: boolean } | null {
  const [tab, kind, ...rest] = hash.replace(/^#/, "").split(":");
  if (tab !== "setup" && !TABS.some(([id]) => id === tab)) return null;
  const msg = decodeURIComponent(rest.join(":"));
  const flash =
    kind === "synced"
      ? `github app connected — ${msg} new target(s) added`
      : kind === "pick"
        ? "github app connected — choose which repositories GHAAR should serve"
        : kind === "error"
          ? `github app: ${msg}`
          : "";
  return { tab: tab as Tab, flash, pick: kind === "pick" };
}

export class App {
  tab: Tab = "dashboard";
  flash = "";
  logs: LogEntry[] = [];
  filter: string | null = null;
  status: Json = null;
  editingProfile: Json | null = null;
  editingTarget: Json | null = null;
  editingNode: Json | null = null;
  /** Join command for a node just added or rotated (contains a one-time token; shown once). */
  joinInfo: Json | null = null;
  /** Target whose workflow-scan findings are shown (#63). */
  scanOpen: number | null = null;
  /** Who is signed in and as what (#24). */
  user: { name: string; role: string } | null = null;
  /** Open debug terminal (#20): output is appended in place so typing survives status polls. */
  term: { id: string; ws: WebSocket; out: string; pending: string[] | null } | null = null;
  jobDetail: Json | null = null;
  /** Runs tab (#82): an open run, and an open job log within it. */
  runDetail: Json | null = null;
  runLog: Json | null = null;
  testResult = "";
  configText = "";
  /** A just-created API token, shown once. */
  newToken: Json | null = null;
  authed = false;
  /** Open "verify setup" panel: target, start time, last server state. */
  verify: { targetId: number; since: number; data: Json | null } | null = null;
  private es: EventSource | null = null;
  private poll: ReturnType<typeof setInterval> | null = null;
  /** Busy jobs stream hundreds of lines a second: batch them and redraw the log at most every 250ms. */
  private logFlush: ReturnType<typeof setInterval> | null = null;
  private logsDirty = false;
  /** What the log panel in the DOM shows: lets render() keep it (and its scroll position) and flushes append. */
  private logView: { filter: string | null; lastSeq: number; seen: Set<string> } | null = null;
  private data: Json = {};

  constructor(
    readonly root: HTMLElement,
    private d: AppDeps,
  ) {
    root.addEventListener("click", (e) => void this.onClick(e));
    root.addEventListener("submit", (e) => void this.onSubmit(e));
    root.addEventListener("input", this.onInput.bind(this));
    root.ownerDocument.addEventListener("keydown", this.onKey.bind(this));
  }

  /** Settings search: hides settings (and empty sections) that don't match. Log search: same for log lines. */
  onInput(e: Event): void {
    const el = e.target as HTMLInputElement;
    if (el.matches("[data-log-search]")) return filterLog(this.root, el.value);
    if (!el.matches("[data-settings-search]")) return;
    const q = el.value.trim().toLowerCase();
    for (const row of Array.from(this.root.querySelectorAll<HTMLElement>("[data-setting]"))) row.hidden = !!q && !row.dataset.setting!.includes(q);
  }

  private pendingG = false;

  /** Keyboard: g then d/p/r/n/h/c/s switches tabs; / focuses the settings search. Ignored while typing. */
  onKey(e: KeyboardEvent): void {
    const t = e.target as HTMLElement;
    if (!this.authed || t.closest?.("input, textarea, select") || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === "/" && this.tab === "settings") {
      e.preventDefault();
      this.root.querySelector<HTMLInputElement>("[data-settings-search]")?.focus();
      return;
    }
    if (this.pendingG) {
      this.pendingG = false;
      const tab = KEY_TABS[e.key];
      if (tab) void this.show(tab);
      return;
    }
    this.pendingG = e.key === "g";
  }

  async api(method: string, path: string, payload?: unknown): Promise<Json> {
    const res = await this.d.fetch(path, {
      method,
      // A string payload is sent as-is (e.g. a YAML config file).
      headers: payload === undefined ? {} : { "Content-Type": typeof payload === "string" ? "application/yaml" : "application/json" },
      body: payload === undefined ? undefined : typeof payload === "string" ? payload : JSON.stringify(payload),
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
    this.user = st.user ?? null;
    if (!st.authenticated) {
      this.root.innerHTML = renderAuth(st.setupRequired, loginError(this.d.hash ?? ""), st.githubLogin);
      return;
    }
    const fromHash = parseHash(this.d.hash ?? "");
    if (fromHash) {
      this.tab = fromHash.tab;
      this.flash = fromHash.flash;
    } else {
      const setup = await this.api("GET", "/api/setup").catch(() => null);
      if (setupIncomplete(setup)) this.tab = "setup";
    }
    this.connectLogs();
    this.poll = this.d.setInterval(() => void this.refreshStatus(), 2000);
    this.logFlush = this.d.setInterval(() => this.flushLogs(), 250);
    await this.show(this.tab);
    if (fromHash?.pick) await this.openPicker();
  }

  /** Loads what the GitHub App can reach and shows the repo picker. */
  async openPicker(): Promise<void> {
    try {
      this.data.picker = await this.api("GET", "/api/github-app/available");
    } catch (e) {
      this.flash = (e as Error).message;
    }
    this.render();
  }

  teardown(): void {
    this.closeTerm();
    this.authed = false;
    this.es?.close();
    this.es = null;
    if (this.poll) this.d.clearInterval(this.poll);
    this.poll = null;
    if (this.logFlush) this.d.clearInterval(this.logFlush);
    this.logFlush = null;
  }

  openTerm(id: string): void {
    this.closeTerm();
    const ws = new this.d.WebSocket(`${this.d.wsBase}/api/debug/${encodeURIComponent(id)}/terminal`);
    // Lines typed before the socket opens are queued, not lost.
    const term = { id, ws, out: "", pending: [] as string[] | null };
    this.term = term;
    ws.onopen = () => {
      for (const line of term.pending ?? []) ws.send(line);
      term.pending = null;
    };
    ws.onmessage = (ev) => {
      term.out = (term.out + String(ev.data)).slice(-100_000);
      const el = this.root.querySelector("[data-term-out]");
      if (el) {
        el.textContent = term.out;
        el.scrollTop = el.scrollHeight;
      }
    };
    ws.onclose = () => {
      term.out += "\n[session closed]\n";
      if (this.term === term) this.render();
    };
    this.render();
  }

  closeTerm(): void {
    this.term?.ws.close();
    this.term = null;
  }

  connectLogs(): void {
    this.es = new this.d.EventSource("/api/logs/stream");
    this.es.onmessage = (ev) => {
      this.logs.push(JSON.parse(ev.data));
      this.logsDirty = true;
    };
  }

  flushLogs(): void {
    if (!this.logsDirty) return;
    this.logsDirty = false;
    if (this.logs.length > 3000) this.logs.splice(0, this.logs.length - 3000);
    this.renderLogs();
  }

  /** Appends lines that arrived since the last draw, instead of rebuilding up to 3000 of them. */
  renderLogs(): void {
    const el = this.root.querySelector<HTMLElement>("[data-logs]");
    const view = this.logView;
    if (!el || !view) return;
    let i = this.logs.length;
    while (i > 0 && this.logs[i - 1]!.seq > view.lastSeq) i--;
    const fresh = this.logs.slice(i);
    if (!fresh.length) return;
    view.lastSeq = fresh.at(-1)!.seq;
    const html = renderLogLines(fresh, view.filter, view.seen);
    if (html.includes("data-empty")) return;
    const stick = el.scrollTop + el.clientHeight >= el.scrollHeight - 20;
    el.querySelector("[data-empty]")?.remove();
    el.insertAdjacentHTML("beforeend", html);
    while (el.childElementCount > 3000) el.firstElementChild!.remove();
    if (stick) el.scrollTop = el.scrollHeight;
  }

  async refreshVerify(): Promise<void> {
    const v = this.verify!;
    try {
      v.data = await this.api("GET", `/api/targets/${v.targetId}/verify?since=${v.since}`);
    } catch {
      /* transient; next poll retries */
    }
    this.render();
  }

  async refreshStatus(): Promise<void> {
    if (this.verify && (this.tab === "targets" || this.tab === "setup")) return this.refreshVerify();
    if (this.term) return;
    try {
      this.status = await this.api("GET", "/api/status");
      // Other tabs only get the top bar refreshed, so a form being edited is never re-rendered.
      if (this.tab === "dashboard") this.render();
      else this.root.querySelector("[data-meta]")?.replaceChildren(...this.metaNodes());
    } catch {
      /* transient; next poll retries */
    }
  }

  async show(tab: Tab): Promise<void> {
    this.tab = tab;
    try {
      // Advisory (banner/wizard only): never let it break a tab.
      this.data.setup = await this.api("GET", "/api/setup").catch(() => null);
      if (tab === "setup") {
        [this.data.app, this.data.targets, this.data.profiles] = await Promise.all([
          this.api("GET", "/api/github-app"),
          this.api("GET", "/api/targets"),
          this.api("GET", "/api/profiles"),
        ]);
      }
      if (tab === "dashboard") this.status = await this.api("GET", "/api/status");
      if (tab === "profiles") this.data.profiles = await this.api("GET", "/api/profiles");
      if (tab === "nodes") this.data.nodes = await this.api("GET", "/api/nodes");
      if (tab === "targets") {
        [this.data.targets, this.data.profiles, this.data.creds, this.data.app, this.status] = await Promise.all([
          this.api("GET", "/api/targets"),
          this.api("GET", "/api/profiles"),
          this.api("GET", "/api/credentials"),
          this.api("GET", "/api/github-app"),
          this.api("GET", "/api/status").catch(() => this.status), // credential quotas (#68)
        ]);
      }
      if (tab === "runs" && !this.runDetail) this.data.runs = await this.api("GET", "/api/runs?limit=30");
      if (tab === "jobs") [this.data.jobs, this.data.usage, this.data.flaky, this.data.slow, this.data.egress] = await Promise.all([this.api("GET", "/api/jobs?limit=200"), this.api("GET", "/api/usage?days=30"), this.api("GET", "/api/flaky"), this.api("GET", "/api/slow-steps"), this.api("GET", "/api/egress").catch(() => null)]);
      if (tab === "jobs") this.data.recommendations = await this.api("GET", "/api/recommendations").catch(() => []);
      if (tab === "cache") this.data.cache = await this.api("GET", "/api/cache");
      if (tab === "settings") [this.data.settings, this.data.tokens, this.data.alerts] = await Promise.all([this.api("GET", "/api/settings/schema"), this.api("GET", "/api/tokens"), this.api("GET", "/api/alerts/log").catch(() => null)]);
    } catch (e) {
      this.flash = (e as Error).message;
    }
    this.render();
  }

  metaHtml(): string {
    return `${this.user ? `<span class="dim" data-user>${h(this.user.name)} · ${h(this.user.role)}</span>` : ""}${this.status ? renderMeta(this.status) : ""}`;
  }

  private metaNodes(): Node[] {
    const t = this.root.ownerDocument.createElement("template");
    t.innerHTML = this.metaHtml();
    return Array.from(t.content.childNodes);
  }

  render(): void {
    if (!this.authed) return;
    const now = Date.now();
    const oldLogs = this.root.querySelector<HTMLElement>("[data-logs]");
    const keepLogs = this.tab === "dashboard" && !!oldLogs && this.logView?.filter === this.filter;
    const views: Record<Tab, () => string> = {
      setup: () => renderSetup(this.data.setup ?? null, this.data.app ?? null, this.data.targets ?? [], this.data.profiles ?? [], this.data.picker ?? null, this.verify),
      dashboard: () => (this.status ? renderDashboard(this.status, [], this.filter, now) + renderDebug(this.status.debug ?? [], this.term, now) : ""),
      profiles: () => renderProfiles(this.data.profiles ?? [], this.editingProfile, this.status?.prewarm ?? {}),
      nodes: () => (this.data.nodes ? renderNodes(this.data.nodes, this.editingNode, this.joinInfo, now) : ""),
      targets: () => renderTargets(this.data.targets ?? [], this.data.profiles ?? [], this.data.creds ?? [], this.editingTarget, this.testResult, this.data.app, this.data.picker ?? null, this.verify, this.status?.watcher?.rateLimits ?? []) + renderScanFor(this.data.targets ?? [], this.scanOpen),
      runs: () => (this.runLog ? renderRunLog(this.runLog) : this.runDetail ? renderRun(this.runDetail) : renderRuns(this.data.runs ?? [], now)),
      jobs: () => renderJobs(this.data.jobs ?? [], this.jobDetail) + renderRecommendations(this.data.recommendations ?? []) + renderEgress(this.data.egress ?? null, now) + renderFlaky(this.data.flaky ?? null) + renderSlowSteps(this.data.slow ?? null) + renderUsage(this.data.usage ?? null),
      cache: () => (this.data.cache ? renderCache(this.data.cache, now) : ""),
      settings: () => (this.data.settings ? renderSettings(this.data.settings) + renderAlertLog(this.data.alerts ?? null, now) + renderConfigIO(this.data.configResult ?? null, this.configText) + renderTokens(this.data.tokens ?? [], this.newToken) + renderDoctor(this.data.doctor ?? null) + renderAudit(this.data.audit ?? null) : ""),
    };
    const active = document.activeElement as HTMLInputElement | null;
    // Avoid clobbering a form the operator is typing into during status polls.
    if (active && active.form && this.root.contains(active)) return;
    this.root.innerHTML = renderShell(this.tab, views[this.tab](), this.flash, this.metaHtml(), setupIncomplete(this.data.setup ?? null));
    const el = this.root.querySelector<HTMLElement>("[data-logs]");
    if (!el) this.logView = null;
    else if (keepLogs) el.replaceWith(oldLogs!); // same element: content and scroll position survive the 2s refresh
    else {
      const seen = new Set<string>();
      el.innerHTML = renderLogLines(this.logs, this.filter, seen);
      this.logView = { filter: this.filter, lastSeq: this.logs.at(-1)?.seq ?? -1, seen };
      el.scrollTop = el.scrollHeight;
    }
  }

  async run(fn: () => Promise<unknown>, success: string): Promise<void> {
    try {
      await fn();
      if (success) this.flash = success;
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
      case "oauth-secret-clear":
        if (!this.d.confirm("Turn off Sign in with GitHub? Signed-in users keep their session until it expires or they log out.")) return;
        return this.run(() => this.api("PUT", "/api/github-app/oauth-secret", {}), "Sign in with GitHub turned off.");
      case "debug-term":
        return this.openTerm(el.dataset.session!);
      case "debug-term-close":
        (document.activeElement as HTMLElement | null)?.blur(); // the button is in the terminal form: let render() run
        this.closeTerm();
        return this.refreshStatus();
      case "debug-release":
        if (!this.d.confirm("Remove this kept container now?")) return;
        if (this.term?.id === el.dataset.session) this.closeTerm();
        return this.run(() => this.api("POST", `/api/debug/${el.dataset.session}/release`, {}), "Debug container released.");
      case "drain":
        return this.run(() => this.api("POST", "/api/actions/drain", {}), "Draining: no new jobs; standby runners removed.");
      case "alert-mute":
        return this.run(() => this.api("POST", "/api/alerts/mute", { kind: el.dataset.kind, minutes: Number(el.dataset.minutes) }), `Muted "${el.dataset.kind}" alerts for ${el.dataset.minutes} minutes (errors still get through).`);
      case "flash-dismiss":
        this.flash = "";
        return this.render();
      case "resume":
        return this.run(() => this.api("POST", "/api/actions/resume", {}), "Resumed.");
      case "kill-all":
        if (!this.d.confirm("Force-kill every runner and sibling container?")) return;
        return this.run(() => this.api("POST", "/api/actions/kill-all", {}), "All runners killed.");
      case "spawn":
        return this.run(() => this.api("POST", "/api/actions/spawn", {}), "Spawned a standby runner.");
      case "profile-prewarm":
        return this.run(() => this.api("POST", `/api/profiles/${id}/prewarm`, {}), "Pre-warm started: the cache column shows progress, the dashboard log shows its output.");
      case "profile-edit":
        this.editingProfile = this.data.profiles.find((p: Json) => p.id === id);
        return this.render();
      case "profile-cancel":
        this.editingProfile = null;
        return this.render();
      case "profile-delete":
        if (!this.d.confirm("Delete this profile?")) return;
        return this.run(() => this.api("DELETE", `/api/profiles/${id}`, {}), "Profile deleted.");
      case "node-edit":
        this.editingNode = this.data.nodes.nodes.find((n: Json) => n.id === id);
        return this.render();
      case "node-cancel":
        this.editingNode = null;
        this.joinInfo = null;
        return this.render();
      case "node-rejoin":
        if (!this.d.confirm("Issue a new join token? The node is disconnected until it re-joins with it.")) return;
        return this.run(async () => {
          this.joinInfo = await this.api("POST", `/api/nodes/${id}/rejoin`, {});
        }, "");
      case "node-delete":
        if (!this.d.confirm("Remove this node? Its runners are treated as lost.")) return;
        this.editingNode = null;
        return this.run(() => this.api("DELETE", `/api/nodes/${id}`, {}), "Node removed.");
      case "target-edit":
        this.editingTarget = this.data.targets.find((t: Json) => t.id === id);
        return this.render();
      case "target-scan":
        this.scanOpen = id;
        return this.run(() => this.api("POST", `/api/targets/${id}/scan`, {}), "Workflow scan finished.");
      case "scan-open":
        this.scanOpen = Number(el.closest("tr")?.querySelector<HTMLElement>('[data-action="target-scan"]')?.dataset.id);
        return this.render();
      case "scan-close":
        this.scanOpen = null;
        return this.render();
      case "target-verify":
        this.verify = { targetId: id, since: Date.now(), data: null };
        return this.refreshVerify();
      case "verify-close":
        this.verify = null;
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
      case "run-open":
        this.runDetail = await this.api("GET", `/api/runs/${el.dataset.repo}/${id}`);
        return this.render();
      case "run-log":
        this.runLog = { job: el.dataset.name, sections: await this.api("GET", `/api/runs/${el.dataset.repo}/jobs/${id}/log`) };
        return this.render();
      case "run-back":
        if (this.runLog) this.runLog = null;
        else this.runDetail = null;
        return this.show("runs");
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
      case "app-sync":
        return this.run(async () => {
          const r = await this.api("POST", "/api/github-app/sync", {});
          this.flash = `synced: ${r.added.length} new target(s)`;
        }, "");
      case "webhook-test":
        return this.run(() => this.api("POST", "/api/github-app/webhook/test", {}), "Asked GitHub to resend the last delivery — refresh in a few seconds.");
      case "setup-dismiss":
        await this.api("POST", "/api/setup/dismiss", {});
        return this.show("dashboard");
      case "audit":
        return this.run(async () => {
          this.data.audit = await this.api("GET", "/api/audit");
        }, "");
      case "doctor":
        return this.run(async () => {
          this.data.doctor = await this.api("GET", "/api/doctor");
        }, "");
      case "app-pick":
        return this.openPicker();
      case "picker-close":
        this.data.picker = null;
        return this.render();
      case "app-disconnect":
        if (!this.d.confirm("Disconnect this GitHub App? Targets using it stop working until reconnected. (Delete the app itself on GitHub.)")) return;
        return this.run(() => this.api("DELETE", `/api/github-app${el.dataset.id ? `?app=${el.dataset.id}` : ""}`, {}), "GitHub App disconnected.");
      case "prepull":
        return this.run(() => this.api("POST", "/api/actions/prepull", {}), "Pulling profile images — progress in the log.");
      case "token-revoke":
        if (!this.d.confirm("Revoke this API token? Scripts using it stop working.")) return;
        this.newToken = null;
        return this.run(() => this.api("DELETE", `/api/tokens/${el.dataset.id}`, {}), "Token revoked.");
      case "config-dry":
        return this.importConfig(true);
      case "test-alert":
        (document.activeElement as HTMLElement | null)?.blur(); // the buttons are in the settings form: let render() run
        return this.run(async () => {
          const r = await this.api("POST", "/api/settings/test-alert", el.dataset.channel ? { channel: el.dataset.channel } : {});
          const line = (r.results as Json[]).map((x) => `${x.channel}: ${x.ok ? "sent ✔" : x.error}`).join(" · ");
          if (!r.ok) throw new Error(`Test alert · ${line}`);
          this.flash = `Test alert · ${line}`;
        }, "");
    }
  }

  /** Config as code (#49): dry run shows the diff; apply imports it. The textarea keeps its text across renders. */
  async importConfig(dryRun: boolean): Promise<void> {
    const ta = this.root.querySelector("[data-config-yaml]") as HTMLTextAreaElement | null;
    this.configText = ta?.value ?? "";
    (document.activeElement as HTMLElement | null)?.blur();
    return this.run(async () => {
      this.data.configResult = await this.api("POST", `/api/config/import${dryRun ? "?dryRun=1" : ""}`, this.configText);
    }, "");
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
          // Drop focus first: render() deliberately skips re-rendering while a form input is focused.
          (document.activeElement as HTMLElement | null)?.blur();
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
      case "github-app": {
        try {
          const r = await this.api("POST", "/api/github-app/manifest", { baseUrl: f.baseUrl, owner: f.owner });
          const post = document.createElement("form");
          post.method = "post";
          post.action = r.action;
          const input = document.createElement("input");
          input.type = "hidden";
          input.name = "manifest";
          input.value = r.manifest;
          post.appendChild(input);
          this.root.appendChild(post);
          post.submit();
        } catch (err) {
          this.flash = (err as Error).message;
          this.render();
        }
        return;
      }
      case "pick": {
        const picks = Array.from(form.querySelectorAll<HTMLInputElement>('input[name="pick"]:checked')).map((el) => {
          const [kind, ...name] = el.value.split(":");
          return { kind, name: name.join(":") };
        });
        this.data.picker = null;
        return this.run(async () => {
          const r = await this.api("POST", "/api/github-app/select", { picks, profileId: Number(f.profileId) });
          this.flash = `added ${r.added.length} target(s)`;
        }, "");
      }
      case "webhook-url":
        (document.activeElement as HTMLElement | null)?.blur();
        return this.run(() => this.api("POST", "/api/github-app/webhook", { publicUrl: f.publicUrl }), "Webhook URL saved on GitHub.");
      case "config-import":
        return this.importConfig(false);
      case "node":
        (document.activeElement as HTMLElement | null)?.blur();
        if (id) {
          this.editingNode = null;
          return this.run(() => this.api("PUT", `/api/nodes/${id}`, { labels: f.labels, maxRunners: Number(f.maxRunners), enabled: f.enabled, standby: f.standby, gpuLabels: f.gpuLabels }), "Node saved.");
        }
        return this.run(async () => {
          this.joinInfo = await this.api("POST", "/api/nodes", { name: f.name, labels: f.labels, maxRunners: Number(f.maxRunners) });
        }, "");
      case "oauth-secret":
        (document.activeElement as HTMLElement | null)?.blur();
        if (!f.secret) return;
        return this.run(() => this.api("PUT", "/api/github-app/oauth-secret", { secret: f.secret }), "Sign in with GitHub is set up; add people in GITHUB_ROLE_MAP.");
      case "term": {
        const input = (e.target as HTMLFormElement).querySelector("input") as HTMLInputElement;
        const line = String(f.line ?? "");
        if (this.term?.pending) this.term.pending.push(line);
        else this.term?.ws.send(line);
        input.value = "";
        return;
      }
      case "token":
        (document.activeElement as HTMLElement | null)?.blur();
        return this.run(async () => {
          this.newToken = await this.api("POST", "/api/tokens", { name: f.name });
        }, "");
      case "settings":
        (document.activeElement as HTMLElement | null)?.blur();
        for (const d of (this.data.settings ?? []) as Json[]) if (d.type === "secret" && f[d.key] === "") delete f[d.key];
        return this.run(() => this.api("PUT", "/api/settings", f), "Settings saved.");
    }
  }
}

export function autoStart(w: Json): App | null {
  const el = w.document?.getElementById("app");
  if (!el || w.__GHAAR_TEST__) return null;
  const app = new App(el, {
    fetch: w.fetch.bind(w),
    EventSource: w.EventSource,
    WebSocket: w.WebSocket,
    wsBase: `${w.location?.protocol === "https:" ? "wss" : "ws"}://${w.location?.host}`,
    setInterval: w.setInterval.bind(w),
    clearInterval: w.clearInterval.bind(w),
    confirm: w.confirm.bind(w),
    hash: w.location?.hash,
  });
  void app.boot();
  return app;
}

autoStart(globalThis);
