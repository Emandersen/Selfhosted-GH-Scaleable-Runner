/**
 * Egress audit mode (#61): record which domains each job looks up, flag never-seen-before ones, and turn the observed
 * set into an allowlist (for the enforcing policy of #29). Audit only: every lookup is forwarded, none is refused.
 *
 * Runners are host-networked, so each audited runner gets its own loopback resolver address (127.53.x.y) via a
 * mounted resolv.conf; a helper container on the host network (src/egress-helper.ts) answers on those addresses and
 * logs which address got which name. Sibling containers point at the helper on the Docker bridge gateway and are
 * recognised by source IP → their `ghaar.parent` label.
 */
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface DnsQuestion {
  id: number;
  name: string;
  type: number;
}

/** The first question of a DNS query (wire format), or null if it isn't one. */
export function parseQuestion(msg: Uint8Array): DnsQuestion | null {
  if (msg.length < 17) return null;
  const view = new DataView(msg.buffer, msg.byteOffset, msg.byteLength);
  if (view.getUint16(4) < 1) return null; // QDCOUNT
  const labels: string[] = [];
  let i = 12;
  for (let guard = 0; guard < 128; guard++) {
    const len = msg[i];
    if (len === undefined || len > 63) return null; // compression pointers don't appear in questions
    i++;
    if (len === 0) break;
    if (i + len > msg.length) return null;
    labels.push(new TextDecoder().decode(msg.subarray(i, i + len)));
    i += len;
  }
  if (i + 4 > msg.length || !labels.length) return null;
  return { id: view.getUint16(0), name: labels.join(".").toLowerCase(), type: view.getUint16(i) };
}

/** A SERVFAIL answer to a query (upstream unreachable): never REFUSED, so audit mode never blocks by design. */
export function servfail(query: Uint8Array): Uint8Array {
  const out = new Uint8Array(query);
  out[2] = 0x80 | (query[2]! & 0x79); // QR=1, keep opcode/RD
  out[3] = 0x80 | 2; // RA=1, RCODE=2 (SERVFAIL)
  return out;
}

/** Forwards a query upstream and returns the reply untouched; logs (address, name) first. */
export async function forward(query: Uint8Array, upstream: (q: Uint8Array) => Promise<Uint8Array>, log: (q: DnsQuestion) => void): Promise<Uint8Array> {
  const q = parseQuestion(query);
  if (q) log(q);
  try {
    return await upstream(query);
  } catch {
    return servfail(query);
  }
}

export interface DomainRow {
  repo: string;
  domain: string;
  count: number;
  firstSeen: number;
  lastSeen: number;
  /** Jobs that looked it up (most recent first, up to 10). */
  jobs: string[];
}

/** Lookups per (repo, domain), with first-seen time and which jobs made them. */
export class EgressLog {
  private db: Database;

  constructor(
    dir: string,
    private now: () => number = Date.now,
  ) {
    mkdirSync(dir, { recursive: true });
    this.db = new Database(join(dir, "egress.sqlite"));
    // One write per DNS lookup a job makes: with the default rollback journal each was several fsyncs on the
    // event loop, which froze the web UI for 30s+ during busy builds.
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    this.db.run(`CREATE TABLE IF NOT EXISTS domains (repo TEXT NOT NULL, domain TEXT NOT NULL, count INTEGER NOT NULL,
      first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, jobs TEXT NOT NULL DEFAULT '[]', PRIMARY KEY (repo, domain))`);
  }

  close(): void {
    this.db.close();
  }

  /**
   * Records many lookups in one transaction; per entry, whether the repo never looked that domain up before.
   * One statement per lookup cost ~1 ms each on a busy disk, and a package install makes thousands.
   */
  recordMany(entries: { repo: string; job: string; domain: string }[]): boolean[] {
    return this.db.transaction(() => entries.map((e) => this.record(e.repo, e.job, e.domain)))();
  }

  /** Records a lookup; true when the repo never looked this domain up before. */
  record(repo: string, job: string, domain: string): boolean {
    const row = this.db.query("SELECT jobs FROM domains WHERE repo = ? AND domain = ?").get(repo, domain) as { jobs: string } | null;
    if (!row) {
      this.db.query("INSERT INTO domains (repo, domain, count, first_seen, last_seen, jobs) VALUES (?, ?, 1, ?, ?, ?)").run(repo, domain, this.now(), this.now(), JSON.stringify([job]));
      return true;
    }
    const jobs = [job, ...(JSON.parse(row.jobs) as string[]).filter((j) => j !== job)].slice(0, 10);
    this.db.query("UPDATE domains SET count = count + 1, last_seen = ?, jobs = ? WHERE repo = ? AND domain = ?").run(this.now(), JSON.stringify(jobs), repo, domain);
    return false;
  }

  domains(repo?: string): DomainRow[] {
    const rows = (repo ? this.db.query("SELECT * FROM domains WHERE repo = ? ORDER BY last_seen DESC").all(repo) : this.db.query("SELECT * FROM domains ORDER BY last_seen DESC LIMIT 1000").all()) as Record<string, any>[];
    return rows.map((r) => ({ repo: r.repo, domain: r.domain, count: r.count, firstSeen: r.first_seen, lastSeen: r.last_seen, jobs: JSON.parse(r.jobs) }));
  }
}

/** Second-level suffixes under which the registrable domain has three labels (example.co.uk). */
const SLD = new Set(["co", "com", "org", "net", "gov", "ac", "edu"]);

function registrable(domain: string): string {
  const p = domain.split(".");
  if (p.length >= 3 && SLD.has(p.at(-2)!) && p.at(-1)!.length === 2) return p.slice(-3).join(".");
  return p.slice(-2).join(".");
}

/**
 * Turns observed domains into an allowlist: a site with 3+ different subdomains becomes `*.site` (plus `site` if it
 * was looked up itself); everything else stays exact. Reverse lookups and single labels are dropped.
 */
export function generateAllowlist(domains: string[]): string[] {
  const names = [...new Set(domains.map((d) => d.toLowerCase().replace(/\.$/, "")))].filter((d) => d.includes(".") && !d.endsWith(".arpa"));
  const bySite = new Map<string, string[]>();
  for (const d of names) bySite.set(registrable(d), [...(bySite.get(registrable(d)) ?? []), d]);
  const out: string[] = [];
  for (const [site, ds] of bySite) {
    const subs = ds.filter((d) => d !== site);
    if (subs.length >= 3) {
      out.push(`*.${site}`);
      if (ds.includes(site)) out.push(site);
    } else out.push(...ds);
  }
  return out.sort();
}

export interface Owner {
  repo: string;
  job: string;
}

/** log.jsonl is rotated to log.jsonl.1 once this much has been read. */
const LOG_ROTATE_BYTES = 4 * 1024 * 1024;

export interface EgressAuditDeps {
  rotateBytes?: number;
  /** $DATA_DIR/egress as GHAAR sees it, and the same directory on the host (for runner mounts). */
  dir: string;
  hostDir: string;
  /** Where lookups are recorded: the EgressLog itself, or a worker that writes it (#90). */
  log: { recordMany(entries: { repo: string; job: string; domain: string }[]): boolean[] | Promise<boolean[]> };
  /** Which repo/job a live runner is working on (null while idle). */
  owner: (runner: string) => Owner | null;
  /** The runner a sibling container (by IP) belongs to (its ghaar.parent label). */
  siblingOwner: (ip: string) => Promise<string | null>;
  /** A repo looked up a domain for the first time. */
  onNew: (o: Owner, domain: string) => void;
  now?: () => number;
}

/** After a runner exits, its lookups still being written to the log are attributed for this long. */
const GRACE_MS = 2 * 60_000;

/** GHAAR's side of egress audit: hands out resolver addresses, publishes map.json, attributes the helper's log. */
export class EgressAudit {
  private ips = new Map<string, string>(); // runner → ip
  private gone = new Map<string, { owner: Owner | null; until: number; ip: string }>(); // recently exited runners
  private lastOwner = new Map<string, Owner>();
  private siblingDns: string | null = null;
  private offset = 0;
  private now: () => number;

  constructor(private d: EgressAuditDeps) {
    this.now = d.now ?? Date.now;
    mkdirSync(join(d.dir, "resolv"), { recursive: true });
    this.writeMap();
    // Lines from before a restart belong to runners that are gone (and were counted then): start at the end.
    const f = join(d.dir, "log.jsonl");
    this.offset = existsSync(f) ? statSync(f).size : 0;
  }

  /** A loopback address for a new audited runner; returns the host path of its resolv.conf. */
  assign(runner: string): { ip: string; resolvConf: string } {
    // an exited runner's address stays reserved through the grace period, so late log lines stay unambiguous
    const used = new Set([...this.ips.values(), ...[...this.gone.values()].filter((g) => g.until > this.now()).map((g) => g.ip)]);
    let n = 2;
    while (used.has(ipFor(n))) n++;
    const ip = ipFor(n);
    this.ips.set(runner, ip);
    writeFileSync(join(this.d.dir, "resolv", `${runner}.conf`), `# GHAAR egress audit (#61)\nnameserver ${ip}\n`);
    this.writeMap();
    return { ip, resolvConf: join(this.d.hostDir, "resolv", `${runner}.conf`) };
  }

  release(runner: string): void {
    const ip = this.ips.get(runner);
    if (!ip) return;
    this.ips.delete(runner);
    rmSync(join(this.d.dir, "resolv", `${runner}.conf`), { force: true });
    this.gone.set(runner, { owner: this.lastOwner.get(runner) ?? null, until: this.now() + GRACE_MS, ip });
    this.lastOwner.delete(runner);
    this.writeMap();
  }

  setSiblingDns(ip: string | null): void {
    this.siblingDns = ip;
    this.writeMap();
  }

  audited(): number {
    return this.ips.size;
  }

  private writeMap(): void {
    const runners = Object.fromEntries([...this.ips].map(([r, ip]) => [ip, r]));
    const tmp = join(this.d.dir, "map.json.tmp");
    writeFileSync(tmp, JSON.stringify({ runners, siblingDns: this.siblingDns }));
    renameSync(tmp, join(this.d.dir, "map.json")); // atomic for the helper
  }

  private ownerOf(runner: string): Owner | null {
    const o = this.d.owner(runner);
    if (o) {
      this.lastOwner.set(runner, o);
      return o;
    }
    return this.gone.get(runner)?.owner ?? this.lastOwner.get(runner) ?? null;
  }

  /** Reads new helper log lines and records them; call every few seconds. */
  async poll(): Promise<void> {
    const f = join(this.d.dir, "log.jsonl");
    if (!existsSync(f)) return;
    const size = statSync(f).size;
    if (size < this.offset) this.offset = 0; // rotated
    if (size === this.offset) return;
    const text = new TextDecoder().decode(new Uint8Array(await Bun.file(f).slice(this.offset, size).arrayBuffer()));
    const end = text.lastIndexOf("\n") + 1; // a half-written last line waits for the next poll
    this.offset += new TextEncoder().encode(text.slice(0, end)).length;
    const byIp = new Map([...[...this.gone].filter(([, g]) => g.until > this.now()).map(([r, g]) => [g.ip, r] as const), ...[...this.ips].map(([r, ip]) => [ip, r] as const)]);
    const batch: { owner: Owner; domain: string }[] = [];
    for (const line of text.slice(0, end).split("\n").filter(Boolean)) {
      let e: { local: string; src: string; name: string };
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      const runner = e.local === this.siblingDns ? await this.d.siblingOwner(e.src) : (byIp.get(e.local) ?? null);
      const owner = runner ? this.ownerOf(runner) : null;
      if (!owner || !e.name) continue;
      batch.push({ owner, domain: e.name });
    }
    // one transaction for the whole poll (see recordMany)
    const isNew = await this.d.log.recordMany(batch.map((b) => ({ repo: b.owner.repo, job: b.owner.job, domain: b.domain })));
    batch.forEach((b, i) => isNew[i] && this.d.onNew(b.owner, b.domain));
    for (const [r, g] of this.gone) if (g.until <= this.now()) this.gone.delete(r);
    // The helper only appends; once everything is read, start a fresh file so it can't grow without bound.
    if (this.offset >= (this.d.rotateBytes ?? LOG_ROTATE_BYTES) && statSync(f).size === this.offset) {
      renameSync(f, `${f}.1`);
      this.offset = 0;
    }
  }

}

function ipFor(n: number): string {
  return `127.53.${(n >> 8) & 255}.${n & 255}`;
}

/** What happens when a repo looks up a domain for the first time: a log line, and an alert if EGRESS_ALERT_NEW. */
export function egressNotice(d: { logs: { publish(runner: string, line: string): unknown }; alert: (a: { title: string; message: string; severity?: "warning"; fields?: { name: string; value: string }[] }) => Promise<unknown>; settings: () => { egressAlertNew: boolean } }, o: Owner, domain: string): void {
  d.logs.publish("orchestrator", `[ghaar] egress: new domain ${domain} contacted by ${o.repo} › ${o.job}`);
  if (d.settings().egressAlertNew) void d.alert({ title: `New domain contacted: ${domain}`, message: `${o.repo} › ${o.job} looked up ${domain} for the first time.`, severity: "warning", fields: [{ name: "repo", value: o.repo }, { name: "job", value: o.job }] });
}
