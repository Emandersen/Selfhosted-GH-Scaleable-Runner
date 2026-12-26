/**
 * Workflow risk scan (#63): flag workflows that are dangerous to run on self-hosted runners, with file:line and a fix.
 * Line-based (not a YAML parser) so every finding points at the exact line; rules are deliberately conservative.
 */
import type { Target } from "./types.ts";

export type Severity = "high" | "medium" | "low";

export interface Finding {
  rule: "pr-target-checkout" | "self-hosted-public" | "script-injection" | "permissions" | "unpinned-action";
  severity: Severity;
  file: string;
  line: number;
  message: string;
  fix: string;
}

/** Event data an outsider controls (titles, bodies, branch names, commit messages…). */
const UNTRUSTED = /\$\{\{[^}]*\b(github\.event\.(issue\.(title|body)|pull_request\.(title|body|head\.ref|head\.label)|comment\.body|review\.body|review_comment\.body|discussion\.(title|body)|pages\.[^}]*\.page_name|commits\.[^}]*\.(message|author\.(name|email))|head_commit\.(message|author\.(name|email))|workflow_run\.head_branch)|github\.head_ref)\b[^}]*\}\}/;
const HEAD_REF = /\$\{\{[^}]*\b(github\.event\.pull_request\.head\.(sha|ref)|github\.head_ref|github\.event\.workflow_run\.head_(sha|branch))\b/;
const FIRST_PARTY = new Set(["actions", "github"]);

const indentOf = (s: string) => s.length - s.trimStart().length;

export function scanWorkflow(file: string, text: string, opts: { publicRepo: boolean }): Finding[] {
  const lines = text.split("\n");
  const out: Finding[] = [];
  const add = (f: Omit<Finding, "file">) => out.push({ file, ...f });
  const privileged = /^\s*(pull_request_target|workflow_run)\s*:|^on:\s*\[?[^#]*\b(pull_request_target|workflow_run)\b|^\s*-\s*(pull_request_target|workflow_run)\s*$/m.test(text);
  // Only pull-request triggers let outsiders run code; push/dispatch/schedule/tags need write access already.
  const prTriggered = /^\s*(pull_request|pull_request_target)\s*:|^on:\s*\[?[^#]*\bpull_request(_target)?\b|^\s*-\s*(pull_request|pull_request_target)\s*$/m.test(text);
  let topPermissions = false;
  // `run: |` block: -1 = not in one, 0 = expecting its first line, n = the body's indentation
  let body = -1;
  lines.forEach((raw, i) => {
    const line = i + 1;
    const s = raw.replace(/\s+#.*$/, "");
    if (body === 0 && s.trim()) body = indentOf(s);
    if (body > 0) {
      if (s.trim() && indentOf(s) < body) body = -1;
      else if (UNTRUSTED.test(s)) add(injection(line, UNTRUSTED.exec(s)![1]!));
    }
    if (/^permissions\s*:/.test(s)) {
      topPermissions = true;
      if (/:\s*write-all\s*$/.test(s)) add({ rule: "permissions", severity: "medium", line, message: "permissions: write-all gives every job a token that can push, release and change settings", fix: "grant only what the jobs need, e.g. `permissions: { contents: read }`" });
    }
    const run = /^(\s*)(?:-\s*)?run\s*:\s*(.*)$/.exec(s);
    if (run) {
      if (/^[|>][-+]?\s*$/.test(run[2]!)) body = 0;
      else if (UNTRUSTED.test(run[2]!)) add(injection(line, UNTRUSTED.exec(run[2]!)![1]!));
    }
    if (opts.publicRepo && prTriggered && /^\s*runs-on\s*:.*\bself-hosted/.test(s)) {
      add({ rule: "self-hosted-public", severity: "high", line, message: "a public repo runs this job on self-hosted runners: anyone who opens a PR can run code on your machines", fix: "use GitHub-hosted runners for public repos, or GHAAR's fork-PR guard (block / isolated profile) and require approval for outside contributors" });
    }
    if (privileged && /^\s*ref\s*:/.test(s) && HEAD_REF.test(s)) {
      add({ rule: "pr-target-checkout", severity: "high", line, message: "pull_request_target / workflow_run checks out the PR's code while holding secrets and a write token", fix: "don't check out untrusted code in privileged workflows; use `pull_request` instead, or keep the checkout and never run its code" });
    }
    const uses = /^\s*(?:-\s*)?uses\s*:\s*["']?([^@\s"']+)@([^\s"']+)/.exec(s);
    if (uses && !uses[1]!.startsWith("./") && !uses[1]!.startsWith("docker://")) {
      const owner = uses[1]!.split("/")[0]!.toLowerCase();
      if (!FIRST_PARTY.has(owner) && !/^[0-9a-f]{40}$/.test(uses[2]!)) {
        add({ rule: "unpinned-action", severity: "low", line, message: `${uses[1]}@${uses[2]} is a third-party action on a movable tag`, fix: `pin it to a full commit SHA: ${uses[1]}@<40-char sha> # ${uses[2]}` });
      }
    }
  });
  if (!topPermissions && lines.some((l) => /^jobs\s*:/.test(l))) {
    add({ rule: "permissions", severity: "low", line: 1, message: "no top-level permissions: jobs get the repository's default token permissions (often read/write)", fix: "add `permissions: { contents: read }` at the top and widen per job where needed" });
  }
  return out.sort((a, b) => a.line - b.line);
}

function injection(line: number, expr: string): Omit<Finding, "file"> {
  return {
    rule: "script-injection",
    severity: "high",
    line,
    message: `\${{ ${expr} }} is expanded into a shell script: a crafted title, branch name or comment runs as code`,
    fix: `pass it through an environment variable: env: { VALUE: \${{ ${expr} }} } and use "$VALUE" in the script`,
  };
}

export interface ScanResult {
  at: number;
  repos: number;
  findings: (Finding & { repo: string })[];
  error: string | null;
}

export interface ScanTarget {
  id: number;
  kind: string;
  name: string;
  credentialId: number | null;
}

export interface ScannerDeps<T extends ScanTarget> {
  /** GET against the GitHub API with a token (GitHub.request). */
  get: <T>(token: string, path: string) => Promise<T>;
  /** The repos a target covers (GitHub.reposFor). */
  repos: (target: T, token: string) => Promise<string[]>;
  token: (credentialId: number | null) => Promise<string | null>;
  load: (targetId: number) => ScanResult | null;
  save: (targetId: number, r: ScanResult) => void;
  /** Called with findings that weren't in the previous scan. */
  onNew: (target: string, findings: ScanResult["findings"]) => void;
  now?: () => number;
}

/** Org targets can span many repos: scan at most this many per run. */
const MAX_REPOS = 30;

export class WorkflowScanner<T extends ScanTarget = ScanTarget> {
  private running = new Map<number, Promise<ScanResult>>();
  private now: () => number;

  constructor(private d: ScannerDeps<T>) {
    this.now = d.now ?? Date.now;
  }

  /** Scans a target; never throws (errors are recorded on the result). Concurrent calls share one scan. */
  scan(target: T): Promise<ScanResult> {
    const busy = this.running.get(target.id);
    if (busy) return busy;
    const p = this.run(target).finally(() => this.running.delete(target.id));
    this.running.set(target.id, p);
    return p;
  }

  /** Scans targets never scanned or scanned more than a day ago (call every few minutes). */
  async scanStale(targets: (T & { enabled: boolean })[]): Promise<void> {
    for (const t of targets) {
      const last = this.d.load(t.id);
      if (t.enabled && (!last || this.now() - last.at > 86_400_000)) await this.scan(t);
    }
  }

  private async run(target: T): Promise<ScanResult> {
    const findings: ScanResult["findings"] = [];
    let repos: string[] = [];
    let error: string | null = null;
    try {
      const token = await this.d.token(target.credentialId);
      if (!token) throw new Error("no credential");
      repos = (await this.d.repos(target, token)).slice(0, MAX_REPOS);
      for (const repo of repos) {
        const info = await this.d.get<{ private: boolean }>(token, `/repos/${repo}`);
        const files = await this.d.get<{ name: string; path: string; type: string }[]>(token, `/repos/${repo}/contents/.github/workflows`).catch((e: { status?: number }) => {
          if (e.status === 404) return [];
          throw e;
        });
        for (const f of files.filter((x) => x.type === "file" && /\.ya?ml$/.test(x.name))) {
          const c = await this.d.get<{ content: string; encoding: string }>(token, `/repos/${repo}/contents/${f.path}`);
          const text = Buffer.from(c.content, "base64").toString("utf8");
          for (const x of scanWorkflow(f.path, text, { publicRepo: !info.private })) findings.push({ repo, ...x });
        }
      }
    } catch (e) {
      const msg = (e as Error).message;
      // GitHub Apps created before #63 lack this permission: say how to fix it instead of a bare 403
      error = /Resource not accessible by integration/.test(msg) && /\/contents\//.test(msg) ? "the GitHub App needs the repository permission Contents: read to scan workflows (App settings → Permissions & events), then accept the update on the installation" : msg;
    }
    const result: ScanResult = { at: this.now(), repos: repos.length, findings, error };
    const key = (x: ScanResult["findings"][number]) => `${x.repo}|${x.file}|${x.rule}|${x.message}`;
    const before = this.d.load(target.id);
    if (before) {
      const old = new Set(before.findings.map(key));
      const fresh = findings.filter((x) => !old.has(key(x)));
      if (fresh.length) this.d.onNew(target.name, fresh);
    }
    this.d.save(target.id, result);
    return result;
  }
}

/** New findings: a log line, and an alert if SCAN_ALERT_NEW (bindable for main.ts). */
export function scanNotice(d: { logs: { publish(runner: string, line: string): unknown }; alert: (a: { title: string; message: string; severity?: "warning"; fields?: { name: string; value: string }[] }) => Promise<unknown>; settings: () => { scanAlertNew: boolean } }, target: string, findings: ScanResult["findings"]): void {
  const lines = findings.map((f) => `${f.repo} ${f.file}:${f.line} ${f.rule} — ${f.message}`);
  d.logs.publish("orchestrator", `[ghaar] workflow scan: ${findings.length} new finding(s) for ${target}: ${lines.join("; ")}`);
  if (d.settings().scanAlertNew) void d.alert({ title: `Workflow risk scan: ${findings.length} new finding(s) in ${target}`, message: lines.slice(0, 10).join("\n"), severity: "warning" });
}

/** Rescans every enabled target whose last scan is a day old (bindable for main.ts's timer). */
export function scanStaleTargets(scanner: WorkflowScanner<Target>, store: { listTargets(): Target[] }): Promise<void> {
  return scanner.scanStale(store.listTargets());
}
