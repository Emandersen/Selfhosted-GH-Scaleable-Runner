import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { Profile, Target } from "./types.ts";

/**
 * Pre-warming (#79): run the well-known setup actions a target's workflows use in a throwaway container built
 * from the profile's image, then commit it as the profile's cache image (the same one AUTO_COMMIT_CACHE
 * produces). Runners then start with e.g. PHP and its build libraries already installed instead of spending
 * minutes in setup-php on every job. Only these actions are ever executed, pinned to the ref the workflow uses,
 * without secrets; inputs that use expressions are left out.
 */
/** Image label holding the hash of the setup steps a cache image was pre-warmed with. */
export const PREWARM_LABEL = "ghaar.prewarm";
const REFRESH_BEFORE_MS = 86_400_000;

export const RUNNABLE = new Set(["shivammathur/setup-php", "actions/setup-node", "actions/setup-python", "actions/setup-go", "actions/setup-java"]);

export interface SetupStep {
  action: string;
  ref: string;
  inputs: Record<string, string>;
}

/** Inputs that read files from the repository (version files, lockfiles for caching). */
const CHECKOUT_INPUT = /-file$|^cache(-dependency-path)?$/;

const indentOf = (l: string) => l.length - l.trimStart().length;

/** Setup steps (deduplicated) found in workflow / composite-action YAML. */
export function extractSetupSteps(texts: string[]): SetupStep[] {
  const out = new Map<string, SetupStep>();
  for (const text of texts) {
    const lines = text.split(/\r?\n/);
    lines.forEach((line, i) => {
      const m = /^(\s*)(-\s+)?uses:\s*["']?([\w.-]+\/[\w.-]+)@([\w.-]+)["']?\s*(#.*)?$/.exec(line);
      if (!m || !RUNNABLE.has(m[3]!.toLowerCase())) return;
      const keyIndent = m[1]!.length + (m[2]?.length ?? 0);
      const step: SetupStep = { action: m[3]!.toLowerCase(), ref: m[4]!, inputs: {} };
      for (let j = i + 1; j < lines.length; j++) {
        const l = lines[j]!;
        if (!l.trim() || l.trim().startsWith("#")) continue;
        if (indentOf(l) < keyIndent || (indentOf(l) === keyIndent && l.trimStart().startsWith("-"))) break;
        if (indentOf(l) === keyIndent && l.trim() === "with:") {
          readInputs(lines, j + 1, keyIndent, step.inputs);
          break;
        }
      }
      out.set(JSON.stringify(step), step);
    });
  }
  return [...out.values()];
}

function readInputs(lines: string[], from: number, parentIndent: number, inputs: Record<string, string>): void {
  for (let k = from; k < lines.length; k++) {
    const l = lines[k]!;
    if (!l.trim()) continue;
    if (indentOf(l) <= parentIndent) return;
    const kv = /^([\w-]+):\s*(.*?)\s*$/.exec(l.trim());
    if (!kv) continue;
    let v = kv[2]!.replace(/\s+#.*$/, "");
    if (v === "|" || v === ">") {
      const block: string[] = [];
      while (k + 1 < lines.length && (!lines[k + 1]!.trim() || indentOf(lines[k + 1]!) > indentOf(l))) block.push(lines[++k]!.trim());
      v = block.filter(Boolean).join(kv[2] === "|" ? "\n" : " ");
    } else v = v.replace(/^(["'])(.*)\1$/, "$2");
    // The warm-up has no checkout: inputs naming repo files or lockfiles could only fail there.
    if (!v.includes("${{") && !CHECKOUT_INPUT.test(kv[1]!)) inputs[kv[1]!] = v;
  }
}

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Bash run inside the warm-up container: fetch each action at its ref and run it like the runner would. */
export function warmScript(steps: SetupStep[]): string {
  const lines = [
    "set -u",
    'W="$(mktemp -d)"',
    'export RUNNER_TEMP="$W/temp" RUNNER_TOOL_CACHE=/opt/hostedtoolcache RUNNER_ENVIRONMENT=self-hosted RUNNER_OS=Linux GITHUB_ACTIONS=true CI=true',
    'mkdir -p "$RUNNER_TEMP"',
    "ok=0 failed=0",
  ];
  steps.forEach((s, i) => {
    const env = Object.entries(s.inputs).map(([k, v]) => q(`INPUT_${k.toUpperCase().replace(/ /g, "_")}=${v}`));
    lines.push(
      `echo ${q(`[ghaar] prewarm: ${s.action}@${s.ref}`)}`,
      `d="$W/a${i}"; mkdir -p "$d"`,
      `if curl -fsSL ${q(`https://codeload.github.com/${s.action}/tar.gz/${s.ref}`)} | tar xz -C "$d" --strip-components=1 \\`,
      `  && main="$(sed -nE 's/^[[:space:]]+main:[[:space:]]*["'"'"']?([^"'"'"' ]+).*/\\1/p' "$d"/action.y*ml | head -1)" && [ -n "$main" ] \\`,
      `  && env GITHUB_ENV="$W/env" GITHUB_PATH="$W/path" GITHUB_OUTPUT="$W/out" GITHUB_STATE="$W/state" GITHUB_ACTION_PATH="$d" ${env.join(" ")} node "$d/$main"; then`,
      "  ok=$((ok+1))",
      "else",
      `  failed=$((failed+1)); echo ${q(`[ghaar] prewarm: ${s.action} failed`)}`,
      "fi",
    );
  });
  lines.push(
    'rm -rf "$W"',
    'echo "[ghaar] prewarm: $ok ok, $failed failed"',
    '[ "$ok" -gt 0 ]',
  );
  return lines.join("\n");
}

export interface PrewarmState {
  state: "warming" | "ready" | "failed" | "skipped";
  at: number;
  steps: number;
  message: string;
}

export interface PrewarmDeps {
  /** Workflow + composite action YAML of a target's repos. */
  files: (target: Target) => Promise<string[]>;
  /** docker build of a generated Dockerfile (BuildKit: layer diffs come from the snapshotter, unlike docker commit). */
  build: (o: { dockerfile: string; files: Record<string, string>; tag: string; log: (line: string) => void }) => Promise<number>;
  /** Credential check, then tag the candidate as the cache image (replacing it); the candidate tag is dropped. */
  promote: (candidate: string, ref: string, baseImage: string) => Promise<boolean>;
  cacheValid: (ref: string) => Promise<boolean>;
  /** The step hash the current cache image was pre-warmed with (null: none, or committed by an ordinary job). */
  cacheLabel: (ref: string) => Promise<string | null>;
  /** Milliseconds until the cache image expires (TTL); a pre-warmed image is rebuilt when under a day (#87). */
  cacheLeft?: (ref: string) => Promise<number | null>;
  profile: (id: number) => Profile | null;
  targets: () => Target[];
  cacheRef: (p: Profile) => string;
  defaultImage: string;
  log: (runner: string, line: string) => void;
  /** Keeps learned workflow files across restarts. */
  persist?: { load(): Record<string, string[]>; save(data: Record<string, string[]>): void };
  now?: () => number;
}

/** JSON file for Prewarmer.learned; a missing or corrupt file starts empty. */
export function learnedFile(path: string): NonNullable<PrewarmDeps["persist"]> {
  return {
    load: () => {
      try {
        return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, string[]>) : {};
      } catch {
        return {};
      }
    },
    save: (data) => {
      writeFileSync(`${path}.tmp`, JSON.stringify(data));
      renameSync(`${path}.tmp`, path);
    },
  };
}

export class Prewarmer {
  readonly states = new Map<number, PrewarmState>();
  /** Workflow files seen in jobs' checkouts, per target: used when the token can't read repo contents. */
  readonly learned = new Map<number, string[]>();
  private running = new Map<number, Promise<void>>();
  private now: () => number;

  constructor(private d: PrewarmDeps) {
    this.now = d.now ?? Date.now;
    for (const [id, texts] of Object.entries(d.persist?.load() ?? {})) this.learned.set(Number(id), texts);
  }

  /** Hourly: rebuilds pre-warmed images that are about to expire, so the TTL never causes a cold start (#87). */
  refresh(): Promise<void> {
    return this.warmAll(this.d.targets());
  }

  /** Warms every profile the given (enabled) targets use; concurrent calls for a profile share one run. */
  async warmAll(targets: Target[], force = false): Promise<void> {
    const byProfile = new Map<number, Target[]>();
    for (const t of targets.filter((x) => x.enabled)) byProfile.set(t.profileId, [...(byProfile.get(t.profileId) ?? []), t]);
    await Promise.all([...byProfile].map(([id, ts]) => this.warm(id, ts, force)));
  }

  /** Records a target's workflow files from a finished job; new or changed ones trigger a pre-warm. */
  learn(targetId: number, texts: string[]): void {
    const changed = JSON.stringify(this.learned.get(targetId)) !== JSON.stringify(texts);
    this.learned.set(targetId, texts);
    if (changed) this.d.persist?.save(Object.fromEntries(this.learned));
    const t = this.d.targets().find((x) => x.id === targetId);
    if (changed && t) void this.warm(t.profileId, this.d.targets().filter((x) => x.enabled && x.profileId === t.profileId));
  }

  warm(profileId: number, targets: Target[], force = false): Promise<void> {
    const busy = this.running.get(profileId);
    if (busy) return busy;
    const p = this.run(profileId, targets, force).finally(() => this.running.delete(profileId));
    this.running.set(profileId, p);
    return p;
  }

  private set(id: number, state: PrewarmState["state"], message: string, steps = 0): void {
    this.states.set(id, { state, at: this.now(), steps, message });
  }

  private async run(profileId: number, targets: Target[], force: boolean): Promise<void> {
    const p = this.d.profile(profileId);
    if (!p) return;
    if (!p.autoCommitCache || p.isolated) return this.set(p.id, "skipped", p.isolated ? "isolated profiles are never pre-warmed" : "turn on AUTO_COMMIT_CACHE to pre-warm");
    const ref = this.d.cacheRef(p);
    this.set(p.id, "warming", "reading workflows");
    const texts = (await Promise.all(targets.map((t) => this.d.files(t).catch(() => [] as string[])))).flat().concat(targets.flatMap((t) => this.learned.get(t.id) ?? []));
    const steps = extractSetupSteps(texts);
    const fresh = await this.d.cacheValid(ref);
    if (!steps.length) return fresh ? this.set(p.id, "ready", "cache image is fresh") : this.set(p.id, "skipped", "no setup actions found in the workflows");
    // A fresh image only counts when it was pre-warmed with these exact steps: one committed after an
    // unrelated job (say, a lint job without PHP) would otherwise block the warm-up forever.
    const hash = Bun.hash(JSON.stringify(steps)).toString(16);
    const expiring = ((await this.d.cacheLeft?.(ref)) ?? Infinity) < REFRESH_BEFORE_MS;
    if (!force && fresh && !expiring && (await this.d.cacheLabel(ref)) === hash) return this.set(p.id, "ready", "cache image is fresh", steps.length);
    this.set(p.id, "warming", `running ${steps.map((s) => s.action).join(", ")}`, steps.length);
    const name = `ghaar-prewarm-${p.id}`;
    const image = p.image || this.d.defaultImage;
    const candidate = `${ref.replace(/:[^:/]*$/, "")}:candidate-prewarm`;
    // The script is bind-mounted, not copied: nothing but what the setup steps install lands in the image.
    const dockerfile = [
      `FROM ${image}`,
      "USER root",
      `RUN --mount=type=bind,source=warm.sh,target=/ghaar-warm.sh --mount=type=tmpfs,target=/opt/hostedtoolcache bash /ghaar-warm.sh`,
      `LABEL ${PREWARM_LABEL}=${hash}`,
      // so a superseded image (untagged by the next build) is pruned like GHAAR's other dangling images
      "LABEL ghaar.managed=1",
    ].join("\n");
    try {
      const code = await this.d.build({ dockerfile, files: { "warm.sh": warmScript(steps) }, tag: candidate, log: (line) => this.d.log(name, line) });
      if (code !== 0) return this.set(p.id, "failed", `warm-up build exited ${code}; see the ${name} log lines`, steps.length);
      await this.d.promote(candidate, ref, image);
      this.set(p.id, "ready", `cache image ${ref} built`, steps.length);
    } catch (e) {
      this.set(p.id, "failed", (e as Error).message, steps.length);
    }
  }
}

/** Workflow and composite-action files of a target's repos, via the GitHub contents API. */
export async function workflowFiles(
  d: { get: <T>(token: string, path: string) => Promise<T>; repos: (t: Target, token: string) => Promise<string[]>; token: (credentialId: number | null) => Promise<string | null> },
  target: Target,
): Promise<string[]> {
  const token = await d.token(target.credentialId);
  if (!token) return [];
  const texts: string[] = [];
  const list = (repo: string, dir: string) => d.get<{ name: string; path: string; type: string }[]>(token, `/repos/${repo}/contents/${dir}`).catch(() => []);
  const read = async (repo: string, path: string) => {
    const c = await d.get<{ content: string }>(token, `/repos/${repo}/contents/${path}`).catch(() => null);
    if (c) texts.push(Buffer.from(c.content, "base64").toString("utf8"));
  };
  for (const repo of (await d.repos(target, token)).slice(0, 30)) {
    for (const f of await list(repo, ".github/workflows")) if (f.type === "file" && /\.ya?ml$/.test(f.name)) await read(repo, f.path);
    for (const a of await list(repo, ".github/actions")) if (a.type === "dir") for (const n of ["action.yml", "action.yaml"]) await read(repo, `${a.path}/${n}`);
  }
  return texts;
}
