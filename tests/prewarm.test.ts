import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { extractSetupSteps, learnedFile, Prewarmer, workflowFiles, warmScript, type PrewarmDeps } from "../src/prewarm.ts";
import type { Profile, Target } from "../src/types.ts";
import { tempDir } from "./helpers.ts";

const wf = `name: CI
on: push
jobs:
  test:
    runs-on: [self-hosted, self-hosted-autoscale]
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
      - uses: shivammathur/setup-php@c91f2a269170e088f7ac26baf75b2ed61772ce8a # v2
        with:
          php-version: '8.4'   # pinned
          # a comment line
          extensions: pdo_pgsql, sqlite3
          coverage: "none"
          tools: \${{ matrix.tools }}

      - name: node
        uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce
        with:
          node-version-file: .nvmrc   # no checkout in the warm-up: dropped
          node-version: 22
          cache: npm
          cache-dependency-path: resources/angular/package-lock.json
      - uses: actions/setup-python@v5
      - run: echo hi
        with:
          ignored: x
`;

describe("extractSetupSteps", () => {
  test("finds runnable setup actions with literal inputs; skips expressions, other actions and other steps' keys", () => {
    expect(extractSetupSteps([wf])).toEqual([
      { action: "shivammathur/setup-php", ref: "c91f2a269170e088f7ac26baf75b2ed61772ce8a", inputs: { "php-version": "8.4", extensions: "pdo_pgsql, sqlite3", coverage: "none" } },
      { action: "actions/setup-node", ref: "8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce", inputs: { "node-version": "22" } },
      { action: "actions/setup-python", ref: "v5", inputs: {} },
    ]);
  });

  test("block scalars, composite actions (no dash), dedupe across files, malformed lines", () => {
    const composite = `runs:
  using: composite
  steps:
    - uses: Shivammathur/Setup-PHP@2.31.0
      with:
        php-version: 8.4
        extensions: |
          intl

          bcmath
        ini-values: >
          memory_limit=1G
          post_max_size=8M
        not a key
    -   uses: actions/setup-go@v5
`;
    const steps = extractSetupSteps([composite, composite, "uses: not-an-action", "  uses: actions/setup-java@v4\n  with:\n"]);
    expect(steps).toEqual([
      { action: "shivammathur/setup-php", ref: "2.31.0", inputs: { "php-version": "8.4", extensions: "intl\nbcmath", "ini-values": "memory_limit=1G post_max_size=8M" } },
      { action: "actions/setup-go", ref: "v5", inputs: {} },
      { action: "actions/setup-java", ref: "v4", inputs: {} },
    ]);
  });
});

describe("warmScript", () => {
  /** Runs the script with stub curl (serves a fake action tarball) and node (records its env). */
  async function run(steps: Parameters<typeof warmScript>[0], opts: { failCurl?: boolean; noMain?: boolean } = {}) {
    const d = tempDir();
    const bin = join(d, "bin");
    const action = join(d, "src", "pkg");
    mkdirSync(bin, { recursive: true });
    mkdirSync(action, { recursive: true });
    writeFileSync(join(action, "action.yml"), opts.noMain ? "runs:\n  using: composite\n" : "runs:\n  using: 'node24'\n  main: 'dist/index.js'\n");
    await Bun.spawn(["tar", "czf", join(d, "a.tgz"), "-C", join(d, "src"), "pkg"]).exited;
    writeFileSync(join(bin, "curl"), opts.failCurl ? "#!/usr/bin/env bash\nexit 22\n" : `#!/usr/bin/env bash\necho "$@" >> "${d}/curl.log"\ncat "${d}/a.tgz"\n`);
    writeFileSync(join(bin, "node"), `#!/usr/bin/env bash\n{ echo "main=$1"; env | grep -E '^(INPUT_|RUNNER_|GITHUB_ENV)' | sort; } >> "${d}/node.log"\n`);
    chmodSync(join(bin, "curl"), 0o755);
    chmodSync(join(bin, "node"), 0o755);
    const p = Bun.spawn(["bash", "-c", warmScript(steps)], { env: { PATH: `${bin}:${process.env.PATH}` }, stdout: "pipe", stderr: "pipe" });
    const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    const read = (f: string) => { try { return readFileSync(join(d, f), "utf8"); } catch { return ""; } };
    return { out, code, node: read("node.log"), curl: read("curl.log") };
  }

  test("downloads each action at its ref and runs its main with INPUT_* env like the runner", async () => {
    const r = await run([{ action: "shivammathur/setup-php", ref: "abc123", inputs: { "php-version": "8.4", extensions: "it's, intl" } }]);
    expect(r.code).toBe(0);
    expect(r.curl).toContain("https://codeload.github.com/shivammathur/setup-php/tar.gz/abc123");
    expect(r.node).toContain("main=");
    expect(r.node).toContain("/dist/index.js");
    expect(r.node).toContain("INPUT_PHP-VERSION=8.4");
    expect(r.node).toContain("INPUT_EXTENSIONS=it's, intl");
    expect(r.node).toContain("RUNNER_ENVIRONMENT=self-hosted");
    expect(r.node).toContain("RUNNER_TOOL_CACHE=/opt/hostedtoolcache");
    expect(r.out).toContain("[ghaar] prewarm: shivammathur/setup-php@abc123");
    expect(r.out).toContain("[ghaar] prewarm: 1 ok, 0 failed");
  });

  test("a failed download or an action without a node main counts as failed; nothing ok exits non-zero", async () => {
    const dl = await run([{ action: "actions/setup-node", ref: "v4", inputs: {} }], { failCurl: true });
    expect(dl.code).not.toBe(0);
    expect(dl.out).toContain("[ghaar] prewarm: actions/setup-node failed");
    expect(dl.out).toContain("0 ok, 1 failed");
    const comp = await run([{ action: "actions/setup-go", ref: "v5", inputs: {} }], { noMain: true });
    expect(comp.code).not.toBe(0);
    expect(comp.node).toBe("");
  });
});

const profile = (over: Partial<Profile> = {}): Profile => ({ id: 1, name: "universal", image: "", labels: [], entrypoint: "", extraFlags: "", autoCommitCache: true, minStandby: 0, maxJobMinutes: 60, isUniversal: true, limits: {}, isolated: false, nodeLabels: [], debugMinutes: 0, sizeCaps: {}, egressAudit: false, ...over }) as Profile;
const target = (over: Partial<Target> = {}): Target => ({ id: 1, kind: "repo", name: "o/r", profileId: 1, credentialId: 1, enabled: true, ...over }) as Target;

function fakes(over: Partial<PrewarmDeps> = {}) {
  const calls: string[][] = [];
  const logs: string[] = [];
  let exit = 0;
  const profiles = new Map<number, Profile>([[1, profile()]]);
  const d: PrewarmDeps = {
    files: async () => [wf],
    // "run" = the docker build, "commit" = promoting the candidate
    build: async (o) => (calls.push(["run", o.tag, o.dockerfile, o.files["warm.sh"]!]), o.log("[ghaar] prewarm: 1 ok, 0 failed"), exit),
    promote: async (c, r, b) => (calls.push(["commit", c, r, b]), true),
    cacheValid: async () => false,
    cacheLabel: async () => null,
    profile: (id) => profiles.get(id) ?? null,
    targets: () => [target(), target({ id: 2, name: "o/off", enabled: false }), target({ id: 3, name: "o/other", profileId: 2 })],
    cacheRef: (p) => `ghaar-cache/${p.name}:latest`,
    defaultImage: "img:default",
    log: (r, l) => void logs.push(`${r} ${l}`),
    now: () => 42,
    ...over,
  };
  return { d, calls, logs, profiles, setExit: (c: number) => (exit = c) };
}

describe("Prewarmer", () => {
  test("builds the cache image from the profile image, logs the output, cleans up", async () => {
    const f = fakes();
    const p = new Prewarmer(f.d);
    await p.warmAll([target(), target({ id: 2, name: "o/off", enabled: false })]);
    const [, tag, dockerfile, script] = f.calls.find((c) => c[0] === "run")!;
    expect(tag).toBe("ghaar-cache/universal:candidate-prewarm");
    expect(dockerfile).toStartWith("FROM img:default\nUSER root\nRUN --mount=type=bind,source=warm.sh,target=/ghaar-warm.sh --mount=type=tmpfs,target=/opt/hostedtoolcache bash /ghaar-warm.sh\n");
    expect(dockerfile).toMatch(/\nLABEL ghaar\.prewarm=[0-9a-f]+\nLABEL ghaar\.managed=1$/);
    expect(script).toContain("shivammathur/setup-php");
    expect(f.calls.find((c) => c[0] === "commit")).toEqual(["commit", "ghaar-cache/universal:candidate-prewarm", "ghaar-cache/universal:latest", "img:default"]);
    expect(f.logs).toEqual(["ghaar-prewarm-1 [ghaar] prewarm: 1 ok, 0 failed"]);
    expect(p.states.get(1)).toEqual({ state: "ready", at: 42, steps: 3, message: "cache image ghaar-cache/universal:latest built" });
  });

  test("states: fresh cache, a cache that appeared meanwhile, failure exit, docker error, no steps, off, isolated, unknown profile", async () => {
    // fresh image pre-warmed with these exact steps: nothing to do
    const probe = fakes();
    const pp = new Prewarmer(probe.d);
    await pp.warm(1, [target()]);
    const hash = /LABEL ghaar\.prewarm=(\w+)/.exec(probe.calls.find((c) => c[0] === "run")![2]!)![1];
    const f = fakes({ cacheValid: async () => true, cacheLabel: async () => hash });
    const p = new Prewarmer(f.d);
    await p.warm(1, [target()]);
    expect(p.states.get(1)).toMatchObject({ state: "ready", message: "cache image is fresh", steps: 3 });
    expect(f.calls).toEqual([]);
    // fresh but committed by an ordinary job (no/other label): rebuilt
    const j = fakes({ cacheValid: async () => true, cacheLabel: async () => null });
    const jp = new Prewarmer(j.d);
    await jp.warm(1, [target()]);
    expect(j.calls.some((c) => c[0] === "commit")).toBe(true);
    // fresh, and no setup steps to compare: ready as is
    const k = fakes({ cacheValid: async () => true, files: async () => [] });
    const kp = new Prewarmer(k.d);
    await kp.warm(1, [target()]);
    expect(kp.states.get(1)).toMatchObject({ state: "ready", message: "cache image is fresh", steps: 0 });

    const h = fakes();
    h.setExit(3);
    const r = new Prewarmer(h.d);
    await r.warm(1, [target()]);
    expect(r.states.get(1)).toMatchObject({ state: "failed", message: "warm-up build exited 3; see the ghaar-prewarm-1 log lines" });
    expect(h.calls.some((c) => c[0] === "commit")).toBe(false);

    const e = fakes({ promote: async () => { throw new Error("credential files /root/.npmrc"); } });
    const s = new Prewarmer(e.d);
    await s.warm(1, [target()]);
    expect(s.states.get(1)).toMatchObject({ state: "failed", message: "credential files /root/.npmrc" });

    const n = fakes({ files: async () => { throw new Error("403"); } });
    const t = new Prewarmer(n.d);
    await t.warm(1, [target()]);
    expect(t.states.get(1)).toMatchObject({ state: "skipped", message: "no setup actions found in the workflows" });

    const o = fakes();
    o.profiles.set(1, profile({ autoCommitCache: false }));
    o.profiles.set(2, profile({ id: 2, isolated: true, image: "img:iso" }));
    const u = new Prewarmer(o.d);
    await u.warm(1, []);
    await u.warm(2, []);
    await u.warm(9, []);
    expect(u.states.get(1)?.message).toBe("turn on AUTO_COMMIT_CACHE to pre-warm");
    expect(u.states.get(2)?.message).toBe("isolated profiles are never pre-warmed");
    expect(u.states.has(9)).toBe(false);
  });

  test("concurrent calls for one profile share a run; a profile image is used when set", async () => {
    const f = fakes();
    f.profiles.set(1, profile({ image: "img:php" }));
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    f.d.files = async () => (await gate, [wf]);
    const p = new Prewarmer(f.d);
    const a = p.warm(1, [target()]);
    const b = p.warm(1, [target()]);
    await new Promise((r) => setTimeout(r, 0));
    expect(p.states.get(1)?.state).toBe("warming");
    release();
    await Promise.all([a, b]);
    expect(f.calls.filter((c) => c[0] === "run")).toHaveLength(1);
    expect(f.calls.find((c) => c[0] === "run")![2]).toStartWith("FROM img:php\n");
    expect(f.calls.find((c) => c[0] === "commit")![3]).toBe("img:php");
  });

  test("workflow files learned from finished jobs: used when the API returns none; new ones trigger a warm, repeats don't", async () => {
    const f = fakes({ files: async () => [] });
    const p = new Prewarmer(f.d);
    p.learn(1, [wf]);
    for (let i = 0; i < 50 && p.states.get(1)?.state !== "ready"; i++) await new Promise((r) => setTimeout(r, 1));
    expect(f.calls.filter((c) => c[0] === "run")).toHaveLength(1);
    expect(p.states.get(1)).toMatchObject({ state: "ready", steps: 3 });
    p.learn(1, [wf]); // unchanged: no new run
    p.learn(99, [wf]); // unknown target: remembered, nothing to warm
    await new Promise((r) => setTimeout(r, 0));
    expect(f.calls.filter((c) => c[0] === "run")).toHaveLength(1);
    expect(p.learned.get(99)).toEqual([wf]);
  });

  test("an image about to expire is rebuilt even when it matches; refresh() covers every target (#87)", async () => {
    const probe = fakes();
    await new Prewarmer(probe.d).warm(1, [target()]);
    const hash = /LABEL ghaar\.prewarm=(\w+)/.exec(probe.calls.find((c) => c[0] === "run")![2]!)![1];
    const soon = fakes({ cacheValid: async () => true, cacheLabel: async () => hash, cacheLeft: async () => 3_600_000 });
    await new Prewarmer(soon.d).refresh();
    expect(soon.calls.some((c) => c[0] === "run")).toBe(true);
    const later = fakes({ cacheValid: async () => true, cacheLabel: async () => hash, cacheLeft: async () => 3 * 86_400_000 });
    const p = new Prewarmer(later.d);
    await p.refresh();
    expect(later.calls).toEqual([]);
    expect(p.states.get(1)?.message).toBe("cache image is fresh");
    const unknown = fakes({ cacheValid: async () => true, cacheLabel: async () => hash, cacheLeft: async () => null });
    await new Prewarmer(unknown.d).warm(1, [target()]);
    expect(unknown.calls).toEqual([]);
  });

  test("default clock", async () => {
    const f = fakes({ now: undefined, cacheValid: async () => true, files: async () => [] });
    const p = new Prewarmer(f.d);
    await p.warm(1, []);
    expect(p.states.get(1)!.at).toBeGreaterThan(1_700_000_000_000);
  });
});

describe("learned workflow persistence", () => {
  test("learned files survive a restart; missing or corrupt file starts empty", async () => {
    const path = join(tempDir(), "learned.json");
    const store = learnedFile(path);
    expect(store.load()).toEqual({});
    const f = fakes({ files: async () => [], persist: store });
    new Prewarmer(f.d).learn(1, [wf]);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ 1: [wf] });
    const again = new Prewarmer(fakes({ persist: learnedFile(path) }).d);
    expect(again.learned.get(1)).toEqual([wf]);
    writeFileSync(path, "{not json");
    expect(learnedFile(path).load()).toEqual({});
  });
});

describe("workflowFiles", () => {
  test("reads workflow files and composite actions of every repo; tolerates missing dirs and unreadable files", async () => {
    const b64 = (s: string) => Buffer.from(s).toString("base64");
    const api: Record<string, unknown> = {
      "/repos/o/a/contents/.github/workflows": [
        { name: "ci.yml", path: ".github/workflows/ci.yml", type: "file" },
        { name: "README.md", path: ".github/workflows/README.md", type: "file" },
        { name: "sub", path: ".github/workflows/sub", type: "dir" },
        { name: "gone.yaml", path: ".github/workflows/gone.yaml", type: "file" },
      ],
      "/repos/o/a/contents/.github/workflows/ci.yml": { content: b64("ci") },
      "/repos/o/a/contents/.github/actions": [
        { name: "build-env", path: ".github/actions/build-env", type: "dir" },
        { name: "x.sh", path: ".github/actions/x.sh", type: "file" },
      ],
      "/repos/o/a/contents/.github/actions/build-env/action.yml": { content: b64("composite") },
    };
    const get = async <T>(_t: string, path: string) => {
      if (!(path in api)) throw Object.assign(new Error("404"), { status: 404 });
      return api[path] as T;
    };
    const deps = { get, repos: async () => ["o/a", "o/b"], token: async () => "tok" };
    expect(await workflowFiles(deps, target())).toEqual(["ci", "composite"]);
    expect(await workflowFiles({ ...deps, token: async () => null }, target())).toEqual([]);
  });
});
