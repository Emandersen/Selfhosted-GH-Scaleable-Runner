import { describe, expect, test } from "bun:test";
import { EgressAudit, EgressLog, egressNotice, forward, generateAllowlist, parseQuestion, servfail } from "../src/egress.ts";
import { bunBind, EgressHelper, main, udpUpstream, upstreamFrom } from "../src/egress-helper.ts";
import { tempDir } from "./helpers.ts";

/** A DNS query for `name` (type A unless given). */
function query(name: string, id = 0x1234, type = 1): Uint8Array {
  const labels = name.split(".").flatMap((l) => [l.length, ...new TextEncoder().encode(l)]);
  return new Uint8Array([id >> 8, id & 255, 0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 0, ...labels, 0, type >> 8, type & 255, 0, 1]);
}

describe("egress audit (#61)", () => {
  test("audit resolver logs domains per job", () => {
    expect(parseQuestion(query("Registry.NPMjs.org"))).toEqual({ id: 0x1234, name: "registry.npmjs.org", type: 1 });
    expect(parseQuestion(query("github.com", 7, 28))).toEqual({ id: 7, name: "github.com", type: 28 });
    // not a query / truncated / no question / pointer → ignored
    expect(parseQuestion(new Uint8Array(5))).toBeNull();
    const noQ = query("a.b");
    noQ[5] = 0;
    expect(parseQuestion(noQ)).toBeNull();
    expect(parseQuestion(query("example.com").subarray(0, 20))).toBeNull();
    const ptr = query("example.com");
    ptr[12] = 0xc0;
    expect(parseQuestion(ptr)).toBeNull();
    const root = query("x");
    root[12] = 0; // empty name
    expect(parseQuestion(root)).toBeNull();
    // per repo and job: counts, first/last seen, the jobs that did it (most recent first)
    let now = 1000;
    const log = new EgressLog(tempDir(), () => now);
    const pragma = (q: string) => Object.values((log as any).db.query(`PRAGMA ${q}`).get())[0];
    expect(pragma("journal_mode")).toBe("wal"); // no fsync per recorded lookup
    expect(pragma("synchronous")).toBe(1);
    expect(log.record("o/r", "build", "registry.npmjs.org")).toBe(true);
    now = 2000;
    expect(log.record("o/r", "test", "registry.npmjs.org")).toBe(false);
    expect(log.record("o/r", "build", "registry.npmjs.org")).toBe(false);
    log.record("o/other", "deploy", "api.example.com");
    expect(log.domains("o/r")).toEqual([{ repo: "o/r", domain: "registry.npmjs.org", count: 3, firstSeen: 1000, lastSeen: 2000, jobs: ["build", "test"] }]);
    expect(log.domains().map((d) => d.repo).sort()).toEqual(["o/other", "o/r"]);
    log.close();
  });

  test("audit mode never refuses a lookup", async () => {
    const seen: string[] = [];
    const reply = new Uint8Array([1, 2, 3]);
    // upstream answers → its reply, unchanged
    expect(await forward(query("evil.example"), async () => reply, (q) => void seen.push(q.name))).toBe(reply);
    expect(seen).toEqual(["evil.example"]);
    // upstream down → SERVFAIL (RCODE 2), never REFUSED (5); same id, QR set, RD kept
    const q = query("a.example", 0xbeef);
    const r = await forward(q, async () => {
      throw new Error("timeout");
    }, () => {});
    expect([r[0], r[1]]).toEqual([0xbe, 0xef]);
    expect(r[2]! & 0x80).toBe(0x80);
    expect(r[2]! & 0x01).toBe(0x01);
    expect(r[3]! & 0x0f).toBe(2);
    expect(servfail(q)[3]! & 0x0f).not.toBe(5);
    // garbage is still forwarded (and not logged)
    const before = seen.length;
    expect(await forward(new Uint8Array([9, 9]), async () => reply, (x) => void seen.push(x.name))).toBe(reply);
    expect(seen).toHaveLength(before);
  });

  test("first-seen domain is flagged", () => {
    const log = new EgressLog(tempDir());
    expect(log.record("o/r", "build", "github.com")).toBe(true);
    expect(log.record("o/r", "build", "github.com")).toBe(false);
    expect(log.record("o/r", "build", "x.ru")).toBe(true); // new for this repo
    expect(log.record("o/r2", "build", "github.com")).toBe(true); // new for another repo
  });

  test("generated allowlist matches observed set", () => {
    const observed = [
      "github.com", "api.github.com", "codeload.github.com", "objects.githubusercontent.com",
      "pkg-containers.githubusercontent.com", "release-assets.githubusercontent.com", "registry.npmjs.org",
      "www.bbc.co.uk", "deb.debian.org", "Deb.Debian.org.", "4.3.2.1.in-addr.arpa", "localhost",
    ];
    expect(generateAllowlist(observed)).toEqual([
      "*.githubusercontent.com", // 3 subdomains → wildcard
      "api.github.com", "codeload.github.com", "deb.debian.org", "github.com", // 2 subdomains: exact
      "registry.npmjs.org", "www.bbc.co.uk",
    ]);
    // the wildcard keeps the bare site when it was looked up itself
    expect(generateAllowlist(["a.x.io", "b.x.io", "c.x.io", "x.io"])).toEqual(["*.x.io", "x.io"]);
    expect(generateAllowlist([])).toEqual([]);
  });
});

describe("egress DNS helper (#61)", () => {
  test("binds one socket per audited runner, forwards and logs by local address; unbinds when they go", async () => {
    const dir = tempDir();
    const { writeFileSync, readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const answers = new Map<string, Uint8Array>();
    const h = new EgressHelper({ dir, port: 25353, bind: bunBind, upstream: async (q) => new Uint8Array([...q.subarray(0, 2), 0x81, 0x80]), now: () => 7 });
    expect(h.readMap()).toEqual({ runners: {}, siblingDns: null });
    writeFileSync(join(dir, "map.json"), JSON.stringify({ runners: { "127.0.0.1": "ghaar-aaa" }, siblingDns: null }));
    await h.sync();
    expect(h.addresses()).toEqual(["127.0.0.1"]);
    // a real UDP client asks; it gets the upstream's answer back
    let got: (b: Uint8Array) => void = () => {};
    const reply = new Promise<Uint8Array>((r) => (got = r));
    const client = await Bun.udpSocket({ socket: { data: (_s, buf) => got(new Uint8Array(buf)) } });
    client.send(query("Example.ORG", 0x4242), 25353, "127.0.0.1");
    const r = await reply;
    client.close();
    expect([r[0], r[1], r[2], r[3]]).toEqual([0x42, 0x42, 0x81, 0x80]);
    const line = JSON.parse(readFileSync(join(dir, "log.jsonl"), "utf8").trim());
    expect(line).toMatchObject({ ts: 7, local: "127.0.0.1", name: "example.org", type: 1 });
    // runner gone → socket released; a broken map is ignored; a bind error is logged, not fatal
    writeFileSync(join(dir, "map.json"), JSON.stringify({ runners: {}, siblingDns: null }));
    await h.sync();
    expect(h.addresses()).toEqual([]);
    writeFileSync(join(dir, "map.json"), "{half");
    expect(h.readMap()).toEqual({ runners: {}, siblingDns: null });
    const logs: string[] = [];
    const bad = new EgressHelper({ dir, port: 1, bind: async () => { throw new Error("EACCES"); }, upstream: async (q) => q, log: (l) => void logs.push(l) });
    writeFileSync(join(dir, "map.json"), JSON.stringify({ runners: {}, siblingDns: "10.9.9.9" }));
    await bad.sync();
    expect(logs).toEqual(["egress-helper: cannot bind 10.9.9.9:1: EACCES"]);
    h.close();
  });

  test("upstream: real UDP round trip, timeout; resolv.conf parsing; entry point", async () => {
    const echo = await Bun.udpSocket({ hostname: "127.0.0.1", port: 25354, socket: { data: (s, buf, port, addr) => void s.send(buf, port, addr) } });
    expect(await udpUpstream("127.0.0.1", 25354)(new Uint8Array([1, 2, 3]))).toEqual(new Uint8Array([1, 2, 3]));
    echo.close();
    await expect(udpUpstream("127.0.0.1", 25355, 2000)(new Uint8Array([1]))).rejects.toThrow(); // nobody listening: refused
    const sink = await Bun.udpSocket({ hostname: "127.0.0.1", port: 25358, socket: { data: () => {} } }); // listens, never answers
    await expect(udpUpstream("127.0.0.1", 25358, 50)(new Uint8Array([1]))).rejects.toThrow("upstream timeout");
    sink.close();
    expect(upstreamFrom("# x\nnameserver 127.53.0.2\nnameserver ::1\nnameserver 193.162.153.164\n")).toBe("193.162.153.164");
    expect(upstreamFrom("nameserver 127.53.0.9\n")).toBeNull();
    const dir = tempDir();
    const { writeFileSync } = await import("node:fs");
    writeFileSync(`${dir}/resolv.conf`, "nameserver 9.9.9.9\n");
    const lines: string[] = [];
    const m = await main([dir, "25356", `${dir}/resolv.conf`], (l) => void lines.push(l));
    expect(lines).toEqual([`egress-helper: forwarding to 9.9.9.9, watching ${dir}/map.json`]);
    m.stop();
    writeFileSync(`${dir}/none.conf`, "");
    const m2 = await main([dir, "25357", `${dir}/none.conf`], () => {});
    m2.stop();
  });
});

describe("egress audit attribution (#61)", () => {
  test("runner addresses, map.json, per-job attribution incl. siblings, grace after exit, first-seen callback", async () => {
    const { readFileSync, appendFileSync, writeFileSync, existsSync } = await import("node:fs");
    const { join } = await import("node:path");
    const dir = tempDir();
    let now = 1000;
    const owners: Record<string, { repo: string; job: string } | null> = { "ghaar-a": { repo: "o/r", job: "build" }, "ghaar-b": null };
    const news: string[] = [];
    const log = new EgressLog(join(dir, "db"), () => now);
    const a = new EgressAudit({ dir, hostDir: "/host/egress", log, owner: (r) => owners[r] ?? null, siblingOwner: async (ip) => (ip === "172.17.0.5" ? "ghaar-a" : null), onNew: (o, d) => void news.push(`${o.repo}/${o.job}: ${d}`), now: () => now });
    expect(JSON.parse(readFileSync(join(dir, "map.json"), "utf8"))).toEqual({ runners: {}, siblingDns: null });
    const ra = a.assign("ghaar-a");
    const rb = a.assign("ghaar-b");
    expect(ra).toEqual({ ip: "127.53.0.2", resolvConf: "/host/egress/resolv/ghaar-a.conf" });
    expect(rb.ip).toBe("127.53.0.3");
    expect(readFileSync(join(dir, "resolv", "ghaar-a.conf"), "utf8")).toContain("nameserver 127.53.0.2");
    a.setSiblingDns("172.17.0.1");
    expect(JSON.parse(readFileSync(join(dir, "map.json"), "utf8"))).toEqual({ runners: { "127.53.0.2": "ghaar-a", "127.53.0.3": "ghaar-b" }, siblingDns: "172.17.0.1" });
    expect(a.audited()).toBe(2);
    await a.poll(); // no log yet
    const line = (local: string, name: string, src = "127.0.0.1") => appendFileSync(join(dir, "log.jsonl"), `${JSON.stringify({ ts: now, local, src, name, type: 1 })}\n`);
    line("127.53.0.2", "registry.npmjs.org");
    line("127.53.0.3", "idle.example"); // runner b has no job: not recorded
    line("172.17.0.1", "pypi.org", "172.17.0.5"); // a sibling of runner a
    line("172.17.0.1", "stranger.example", "172.17.0.99"); // unknown sibling
    line("10.0.0.1", "nobody.example");
    line("127.53.0.2", "registry.npmjs.org"); // a repeat within the same poll: counted, not "new" twice
    appendFileSync(join(dir, "log.jsonl"), "not json\n");
    appendFileSync(join(dir, "log.jsonl"), '{"local":"127.53.0.2","src":"x","na'); // half-written
    const batches: number[] = [];
    const orig = log.recordMany.bind(log);
    log.recordMany = (e) => (batches.push(e.length), orig(e));
    await a.poll();
    expect(batches).toEqual([3]); // the whole poll is one transaction (one statement each froze the UI)
    expect(log.domains("o/r").map((d) => d.domain).sort()).toEqual(["pypi.org", "registry.npmjs.org"]);
    expect(log.domains("o/r").find((d) => d.domain === "registry.npmjs.org")!.count).toBe(2);
    expect(news).toEqual(["o/r/build: registry.npmjs.org", "o/r/build: pypi.org"]);
    await a.poll(); // nothing new (half line waits)
    appendFileSync(join(dir, "log.jsonl"), 'me":"late.example"}\n');
    // runner a exits: its address stays reserved; late lines still count for its last job
    owners["ghaar-a"] = null;
    a.release("ghaar-a");
    a.release("ghaar-a"); // twice is fine
    expect(existsSync(join(dir, "resolv", "ghaar-a.conf"))).toBe(false);
    expect(a.assign("ghaar-c").ip).toBe("127.53.0.4"); // .2 still reserved
    await a.poll();
    expect(log.domains("o/r").map((d) => d.domain)).toContain("late.example");
    // after the grace period the address is free again and late lines are dropped
    now += 3 * 60_000;
    line("127.53.0.2", "too-late.example");
    await a.poll();
    expect(log.domains("o/r").map((d) => d.domain)).not.toContain("too-late.example");
    expect(a.assign("ghaar-d").ip).toBe("127.53.0.2");
    // log rotated (smaller) → read from the start
    writeFileSync(join(dir, "log.jsonl"), "");
    owners["ghaar-d"] = { repo: "o/r", job: "deploy" };
    line("127.53.0.2", "deploy.example");
    await a.poll();
    expect(news.at(-1)).toBe("o/r/deploy: deploy.example");
  });
});

describe("egress plumbing (#61)", () => {
  test("docker: sibling IP → parent runner; bridge gateway; new-domain notice", async () => {
    const { Docker } = await import("../src/docker.ts");
    const { FakeExec } = await import("./helpers.ts");
    const exec = new FakeExec();
    exec.on((x) => (x[1] === "ps" ? { stdout: "c1\nc2" } : x[1] === "inspect" ? { stdout: "ghaar-a 172.17.0.5\nghaar-b 172.18.0.2 172.17.0.9" } : x[1] === "network" ? { stdout: "172.17.0.1\n" } : undefined));
    const d = new Docker(exec);
    expect(await d.siblingOwner("172.17.0.9")).toBe("ghaar-b");
    expect(await d.siblingOwner("10.0.0.1")).toBeNull();
    expect(await d.bridgeGateway()).toBe("172.17.0.1");
    const empty = new FakeExec().on((x) => (x[1] === "ps" ? { stdout: "" } : x[1] === "network" ? { code: 1 } : undefined));
    expect(await new Docker(empty).siblingOwner("1.2.3.4")).toBeNull();
    expect(await new Docker(empty).bridgeGateway()).toBeNull();
    const lines: string[] = [];
    const alerts: string[] = [];
    const deps = { logs: { publish: (_r: string, l: string) => lines.push(l) }, alert: async (a: { title: string }) => void alerts.push(a.title), settings: () => ({ egressAlertNew: false }) };
    egressNotice(deps, { repo: "o/r", job: "build" }, "x.ru");
    expect(lines).toEqual(["[ghaar] egress: new domain x.ru contacted by o/r › build"]);
    expect(alerts).toEqual([]);
    egressNotice({ ...deps, settings: () => ({ egressAlertNew: true }) }, { repo: "o/r", job: "build" }, "y.ru");
    expect(alerts).toEqual(["New domain contacted: y.ru"]);
  });
});

describe("egress log position and rotation (perf)", () => {
  test("starts at the end of an existing log (no re-counting after a restart) and rotates once read past the limit", async () => {
    const { appendFileSync, existsSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const dir = tempDir();
    const line = (name: string) => `${JSON.stringify({ ts: 1, local: "127.53.0.2", src: "127.0.0.1", name, type: 1 })}\n`;
    writeFileSync(join(dir, "log.jsonl"), line("before-restart.example"));
    const log = new EgressLog(join(dir, "db"));
    const a = new EgressAudit({ dir, hostDir: "/h", log, owner: () => ({ repo: "o/r", job: "j" }), siblingOwner: async () => null, onNew: () => {}, rotateBytes: 200 });
    a.assign("ghaar-a");
    await a.poll();
    expect(log.domains("o/r")).toEqual([]); // the old line was skipped
    appendFileSync(join(dir, "log.jsonl"), line("after.example"));
    await a.poll();
    expect(log.domains("o/r").map((d) => d.domain)).toEqual(["after.example"]);
    expect(existsSync(join(dir, "log.jsonl.1"))).toBe(false); // still under 200 bytes read
    appendFileSync(join(dir, "log.jsonl"), line("x".repeat(150) + ".example"));
    await a.poll();
    expect(existsSync(join(dir, "log.jsonl.1"))).toBe(true); // rotated after reading everything
    expect(existsSync(join(dir, "log.jsonl"))).toBe(false);
    appendFileSync(join(dir, "log.jsonl"), line("fresh.example")); // the helper starts a new file
    await a.poll();
    expect(log.domains("o/r").map((d) => d.domain)).toContain("fresh.example");
  });
});
