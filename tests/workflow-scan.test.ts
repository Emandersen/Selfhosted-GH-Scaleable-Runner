import { describe, expect, test } from "bun:test";
import { scanNotice, scanStaleTargets, scanWorkflow, WorkflowScanner } from "../src/workflow-scan.ts";

const pub = { publicRepo: true };
const priv = { publicRepo: false };
const rules = (f: ReturnType<typeof scanWorkflow>) => f.map((x) => `${x.rule}@${x.line}`);

const SAFE = `name: ci
permissions:
  contents: read
on: [push, pull_request]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - uses: oven-sh/setup-bun@4bc047ad259df6fc24a6c9b0f9a0cb08cf17fbe5 # v2
      - run: bun test
      - run: |
          echo "branch is $BRANCH"
        env:
          BRANCH: \${{ github.head_ref }}
`;

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

describe("GHAAR's own workflows (#74)", () => {
  test("GHAAR's own workflows have no findings", () => {
    const dir = join(import.meta.dir, "..", ".github", "workflows");
    for (const f of readdirSync(dir).filter((n) => /\.ya?ml$/.test(n))) expect({ f, findings: scanWorkflow(f, readFileSync(join(dir, f), "utf8"), { publicRepo: true }) }).toEqual({ f, findings: [] });
  });

  test("self-hosted in a public repo is only a risk when pull requests can trigger the workflow", () => {
    const job = "jobs:\n  a:\n    runs-on: [self-hosted]\n";
    const rule = (on: string) => scanWorkflow("w.yml", `permissions: {}\n${on}\n${job}`, { publicRepo: true }).filter((x) => x.rule === "self-hosted-public").length;
    expect(rule("on:\n  workflow_dispatch:")).toBe(0);
    expect(rule("on:\n  push:\n    branches: [main]")).toBe(0);
    expect(rule("on:\n  pull_request:")).toBe(1);
    expect(rule("on: [push, pull_request_target]")).toBe(1);
    expect(rule("on:\n  - pull_request")).toBe(1);
  });
});

describe("workflow risk scan (#63)", () => {
  test("pull_request_target with head checkout flagged", () => {
    const wf = `permissions: { contents: read }
on:
  pull_request_target:
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
        with:
          ref: \${{ github.event.pull_request.head.sha }}
      - run: npm test
`;
    const f = scanWorkflow(".github/workflows/pr.yml", wf, priv);
    expect(rules(f)).toEqual(["pr-target-checkout@10"]);
    expect(f[0]).toMatchObject({ file: ".github/workflows/pr.yml", severity: "high" });
    // the same checkout under plain pull_request is fine; workflow_run head is flagged too
    expect(rules(scanWorkflow("a.yml", wf.replace("pull_request_target", "pull_request"), priv))).toEqual([]);
    const wr = `permissions: read-all\non: [workflow_run]\njobs:\n  x:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v5\n        with:\n          ref: \${{ github.event.workflow_run.head_sha }}\n`;
    expect(rules(scanWorkflow("b.yml", wr, priv))).toEqual(["pr-target-checkout@9"]);
  });

  test("self-hosted label in public repo flagged", () => {
    const wf = `permissions: {}\non: pull_request\njobs:\n  a:\n    runs-on: [self-hosted-autoscale, gpu]\n  b:\n    runs-on: self-hosted\n  c:\n    runs-on: ubuntu-latest\n`;
    expect(rules(scanWorkflow("x.yml", wf, pub))).toEqual(["self-hosted-public@5", "self-hosted-public@7"]);
    expect(rules(scanWorkflow("x.yml", wf, priv))).toEqual([]); // private repo: expected use
  });

  test("event expression in run: flagged", () => {
    const wf = `permissions: {}
on: [issues, pull_request]
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - run: echo "\${{ github.event.issue.title }}"
      - name: multi
        run: |
          echo start
          git checkout \${{ github.head_ref }}  # attacker-controlled branch name
          echo "\${{ github.event.pull_request.number }}"
      - name: after
        with:
          note: \${{ github.event.issue.body }}
      - run: >-
          echo \${{ github.event.comment.body }}
`;
    const f = scanWorkflow("i.yml", wf, priv);
    expect(rules(f)).toEqual(["script-injection@7", "script-injection@11", "script-injection@17"]); // number is safe; `with:` isn't a script
    expect(f[0]!.fix).toContain("env:");
    expect(f[0]!.message).toContain("github.event.issue.title");
  });

  test("permissions missing or write-all; unpinned third-party actions", () => {
    const wf = `on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v5\n      - uses: some/action@v1\n      - uses: "other/thing@main"\n      - uses: ./local-action\n      - uses: docker://alpine:3\n      - uses: pinned/act@0123456789abcdef0123456789abcdef01234567\n`;
    const f = scanWorkflow("p.yml", wf, priv);
    expect(rules(f)).toEqual(["permissions@1", "unpinned-action@7", "unpinned-action@8"]);
    expect(f[1]!.fix).toBe("pin it to a full commit SHA: some/action@<40-char sha> # v1");
    expect(rules(scanWorkflow("w.yml", `permissions: write-all\non: push\njobs: {}\n`, priv))).toEqual(["permissions@1"]);
    expect(rules(scanWorkflow("n.yml", "name: not a workflow\n", priv))).toEqual([]); // no jobs: no permissions finding
  });

  test("safe workflow has no findings", () => {
    expect(scanWorkflow("ci.yml", SAFE, pub)).toEqual([]);
  });
});

describe("scanner (#63)", () => {
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  function setup(files: Record<string, string>, opts: { private?: boolean; fail?: string; noDir?: boolean; token?: string | null } = {}) {
    const saved = new Map<number, any>();
    const news: string[][] = [];
    let now = 1000;
    const get = async <T,>(_t: string, path: string): Promise<T> => {
      if (opts.fail && path.includes(opts.fail)) throw Object.assign(new Error(`GitHub 500 for ${path}`), { status: 500 });
      if (path === "/repos/o/r") return { private: !!opts.private } as T;
      if (path === "/repos/o/r/contents/.github/workflows") {
        if (opts.noDir) throw Object.assign(new Error("Not Found"), { status: 404 });
        return [...Object.keys(files).map((n) => ({ name: n, path: `.github/workflows/${n}`, type: "file" })), { name: "sub", path: ".github/workflows/sub", type: "dir" }] as T;
      }
      const name = path.split("/").pop()!;
      return { content: b64(files[name]!), encoding: "base64" } as T;
    };
    const s = new WorkflowScanner({ get, repos: async () => ["o/r"], token: async () => (opts.token === undefined ? "tok" : opts.token), load: (id) => saved.get(id) ?? null, save: (id, r) => void saved.set(id, r), onNew: (_t, f) => void news.push(f.map((x) => x.rule)), now: () => now });
    return { s, saved, news, advance: (ms: number) => (now += ms) };
  }
  const target = { id: 1, kind: "repo", name: "o/r", credentialId: 1, enabled: true };

  test("reads every workflow, scans with the repo's visibility, alerts only on new findings", async () => {
    const c = setup({ "ci.yml": "permissions: {}\non: pull_request\njobs:\n  a:\n    runs-on: self-hosted\n", "README.txt": "x", "deploy.yaml": "on: push\njobs: {}\n" });
    const r = await c.s.scan(target);
    expect(r.error).toBeNull();
    expect(r.repos).toBe(1);
    expect(r.findings.map((f) => `${f.repo} ${f.file}:${f.line} ${f.rule}`)).toEqual(["o/r .github/workflows/ci.yml:5 self-hosted-public", "o/r .github/workflows/deploy.yaml:1 permissions"]);
    expect(c.news).toEqual([]); // first scan: baseline, no alert
    const again = await c.s.scan(target);
    expect(again.findings).toHaveLength(2);
    expect(c.news).toEqual([]); // nothing new
    // concurrent scans share one run
    const [a, b] = await Promise.all([c.s.scan(target), c.s.scan(target)]);
    expect(a).toBe(b);
  });

  test("API error does not block target add", async () => {
    // scan errors are recorded on the result and never thrown
    const c = setup({ "ci.yml": "on: push\n" }, { fail: "/contents/.github/workflows/ci.yml" });
    const r = await c.s.scan(target);
    expect(r).toMatchObject({ findings: [], error: "GitHub 500 for /repos/o/r/contents/.github/workflows/ci.yml" });
    expect((await setup({}, { token: null }).s.scan(target)).error).toBe("no credential");
    // an App without Contents: read gets an actionable message
    const noPerm = setup({});
    (noPerm.s as any).d.get = async (_t: string, p: string) => {
      if (p.includes("/contents/")) throw new Error(`GitHub 403 for ${p}: {"message":"Resource not accessible by integration"}`);
      return { private: true };
    };
    expect((await noPerm.s.scan(target)).error).toContain("needs the repository permission Contents: read");
    // a repo without workflows is simply clean
    expect((await setup({}, { noDir: true }).s.scan(target))).toMatchObject({ findings: [], error: null });
  });

  test("new findings alert; stale targets are rescanned daily", async () => {
    const files: Record<string, string> = { "ci.yml": "permissions: {}\non: push\njobs: {}\n" };
    const c = setup(files, { private: true });
    await c.s.scanStale([target, { ...target, id: 2, enabled: false }]);
    expect(c.saved.has(1)).toBe(true);
    expect(c.saved.has(2)).toBe(false); // disabled
    files["ci.yml"] = "permissions: {}\non: push\njobs:\n  a:\n    steps:\n      - uses: evil/act@v1\n";
    await c.s.scanStale([target]); // scanned < 1 day ago: skipped
    expect(c.news).toEqual([]);
    c.advance(86_400_001);
    await c.s.scanStale([target]);
    expect(c.news).toEqual([["unpinned-action"]]);
  });
});

describe("scan wiring (#63)", () => {
  test("notice logs, alerts only when enabled; stale-target helper; store round trip", async () => {
    const lines: string[] = [];
    const alerts: string[] = [];
    const f = [{ repo: "o/r", file: ".github/workflows/x.yml", line: 3, rule: "script-injection" as const, severity: "high" as const, message: "m", fix: "x" }];
    const d = { logs: { publish: (_r: string, l: string) => lines.push(l) }, alert: async (a: { title: string }) => void alerts.push(a.title), settings: () => ({ scanAlertNew: false }) };
    scanNotice(d, "o/r", f);
    expect(lines).toEqual(["[ghaar] workflow scan: 1 new finding(s) for o/r: o/r .github/workflows/x.yml:3 script-injection — m"]);
    expect(alerts).toEqual([]);
    scanNotice({ ...d, settings: () => ({ scanAlertNew: true }) }, "o/r", f);
    expect(alerts).toEqual(["Workflow risk scan: 1 new finding(s) in o/r"]);
    const seen: number[] = [];
    await scanStaleTargets({ scanStale: async (ts: { id: number }[]) => void seen.push(...ts.map((t) => t.id)) } as never, { listTargets: () => [{ id: 7 }, { id: 8 }] as never });
    expect(seen).toEqual([7, 8]);
    const { testStore } = await import("./helpers.ts");
    const store = testStore();
    expect(store.scanResult(1)).toBeNull();
    store.saveScan(1, { at: 5, repos: 1, findings: [], error: null });
    expect(store.scanResult(1)).toEqual({ at: 5, repos: 1, findings: [], error: null });
  });
});
