/**
 * LAN `actions/cache` server (#21): the Actions cache service v2 protocol that @actions/cache speaks, served by the
 * controller so restores run at LAN speed.
 *
 *   POST {ACTIONS_RESULTS_URL}twirp/github.actions.results.api.v1.CacheService/{CreateCacheEntry,
 *        FinalizeCacheEntryUpload, GetCacheEntryDownloadURL}   (JSON)
 *   PUT  …/blob/<id>                         single-shot upload (Azure "Put Blob")
 *   PUT  …/blob/<id>?comp=block&blockid=…     staged block (Azure "Put Block"), then
 *   PUT  …/blob/<id>?comp=blocklist           commit blocks in order (Azure "Put Block List")
 *   GET / HEAD …/blob/<id>                   download (Range supported)
 *
 * The runner token travels in the host name, http://<token>.ghaar-cache:<port>/ (each runner container maps that
 * name to GHAAR in its own /etc/hosts): @actions/cache resolves `/twirp/…` against ACTIONS_RESULTS_URL, dropping any
 * path or query. The token is minted per runner and resolves to its target, which namespaces entries, so one repo can
 * never read or poison another's cache. Unknown tokens get 404.
 */

/** Host name suffix runners use for the LAN cache. */
export const CACHE_HOST = "ghaar-cache";

/** The runner token in a `<token>.ghaar-cache[:port]` Host header, or null. */
export function cacheToken(host: string | null): string | null {
  return /^([a-f0-9]{32})\.ghaar-cache(?::\d{1,5})?$/i.exec(host ?? "")?.[1]?.toLowerCase() ?? null;
}
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const TWIRP = "twirp/github.actions.results.api.v1.CacheService/";
/** One cache entry may not exceed this (GitHub's own limit is 10 GB per repo). */
export const MAX_ENTRY_BYTES = 10 * 1024 ** 3;
const MAX_KEY = 512;
const MAX_BLOCKS = 50_000;

interface Entry {
  id: number;
  scope: string;
  key: string;
  version: string;
  size: number;
  committed: number;
  created_at: number;
  last_used_at: number;
}

export interface CacheServerDeps {
  dir: string;
  /** localCacheMaxGb: total size kept before least-recently-used entries are evicted. */
  settings: () => { localCacheMaxGb: number };
  /** Runner token → scope (its target), or null for unknown/idle runners. */
  scope: (token: string) => string | null;
  log: (line: string) => void;
  now?: () => number;
}

export interface CacheStats {
  entries: number;
  bytes: number;
  maxBytes: number;
  hits: number;
  misses: number;
}

const json = (data: unknown, status = 200) => Response.json(data, { status });
const twirpError = (code: string, msg: string, status: number) => json({ code, msg }, status);

export class CacheServer {
  private db: Database;
  private now: () => number;
  private hits = 0;
  private misses = 0;

  constructor(private d: CacheServerDeps) {
    this.now = d.now ?? Date.now;
    mkdirSync(join(d.dir, "blobs"), { recursive: true });
    this.db = new Database(join(d.dir, "index.sqlite"));
    this.db.run(`CREATE TABLE IF NOT EXISTS entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, key TEXT NOT NULL, version TEXT NOT NULL,
      size INTEGER NOT NULL DEFAULT 0, committed INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL)`);
  }

  close(): void {
    this.db.close();
  }

  private blob(id: number): string {
    return join(this.d.dir, "blobs", String(id));
  }

  private blocks(id: number): string {
    return join(this.d.dir, "blobs", `${id}.blocks`);
  }

  stats(): CacheStats {
    const r = this.db.query("SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS b FROM entries WHERE committed = 1").get() as { n: number; b: number };
    return { entries: r.n, bytes: r.b, maxBytes: this.maxBytes(), hits: this.hits, misses: this.misses };
  }

  private maxBytes(): number {
    return this.d.settings().localCacheMaxGb * 1024 ** 3;
  }

  /** Handles a request addressed to <token>.ghaar-cache (see cacheToken); null if it isn't one. */
  async handle(req: Request, url: URL): Promise<Response | null> {
    const token = cacheToken(url.host); // Bun builds req.url from the Host header
    if (!token) return null;
    const scope = this.d.scope(token);
    if (!scope) return new Response("not found\n", { status: 404 });
    const rest = url.pathname.slice(1);
    try {
      if (rest.startsWith(TWIRP) && req.method === "POST") return await this.twirp(rest.slice(TWIRP.length), scope, req, url);
      const blob = /^blob\/(\d{1,15})$/.exec(rest);
      if (blob) return await this.blobRequest(Number(blob[1]), scope, req, url);
    } catch (e) {
      return twirpError("invalid_argument", (e as Error).message.slice(0, 200), 400);
    }
    return new Response("not found\n", { status: 404 });
  }

  private async twirp(method: string, scope: string, req: Request, url: URL): Promise<Response> {
    if ((Number(req.headers.get("content-length")) || 0) > 64 * 1024) throw new Error("request too large");
    const b = (await req.json()) as Record<string, unknown>;
    const key = String(b.key ?? "");
    const version = String(b.version ?? "");
    if (!key || key.length > MAX_KEY || key.includes(",") || !version || version.length > MAX_KEY) throw new Error("invalid key or version");
    const base = `${url.origin}/blob/`;
    if (method === "CreateCacheEntry") {
      // An existing committed entry with the same key + version is immutable (like GitHub).
      const exists = this.db.query("SELECT id FROM entries WHERE scope = ? AND key = ? AND version = ? AND committed = 1").get(scope, key, version);
      if (exists) return json({ ok: false, signed_upload_url: "" });
      this.db.query("DELETE FROM entries WHERE scope = ? AND key = ? AND version = ? AND committed = 0").run(scope, key, version);
      const r = this.db.query("INSERT INTO entries (scope, key, version, created_at, last_used_at) VALUES (?, ?, ?, ?, ?) RETURNING id").get(scope, key, version, this.now(), this.now()) as { id: number };
      return json({ ok: true, signed_upload_url: `${base}${r.id}` });
    }
    if (method === "FinalizeCacheEntryUpload") {
      const e = this.db.query("SELECT * FROM entries WHERE scope = ? AND key = ? AND version = ? AND committed = 0 ORDER BY id DESC").get(scope, key, version) as Entry | null;
      if (!e || !existsSync(this.blob(e.id))) return json({ ok: false, entry_id: "0" });
      const size = statSync(this.blob(e.id)).size;
      this.db.query("UPDATE entries SET committed = 1, size = ?, last_used_at = ? WHERE id = ?").run(size, this.now(), e.id);
      this.evict();
      this.d.log(`[ghaar] cache: saved ${scope} ${key} (${size} bytes)`);
      return json({ ok: true, entry_id: String(e.id) });
    }
    if (method === "GetCacheEntryDownloadURL") {
      const restore = (Array.isArray(b.restore_keys) ? b.restore_keys : []).map(String).filter((k) => k && k.length <= MAX_KEY);
      const e = this.lookup(scope, key, restore, version);
      if (!e) {
        this.misses++;
        return json({ ok: false, signed_download_url: "", matched_key: "" });
      }
      this.hits++;
      this.db.query("UPDATE entries SET last_used_at = ? WHERE id = ?").run(this.now(), e.id);
      return json({ ok: true, signed_download_url: `${base}${e.id}`, matched_key: e.key });
    }
    return twirpError("not_found", `unknown method ${method.slice(0, 60)}`, 404);
  }

  /** Exact key first, then each restore key as a prefix (newest match wins); the version must always match. */
  private lookup(scope: string, key: string, restoreKeys: string[], version: string): Entry | null {
    const exact = this.db.query("SELECT * FROM entries WHERE scope = ? AND key = ? AND version = ? AND committed = 1").get(scope, key, version) as Entry | null;
    if (exact) return exact;
    for (const prefix of restoreKeys) {
      const like = `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      const hit = this.db
        .query("SELECT * FROM entries WHERE scope = ? AND version = ? AND committed = 1 AND key LIKE ? ESCAPE '\\' ORDER BY created_at DESC, id DESC")
        .get(scope, version, like) as Entry | null;
      if (hit) return hit;
    }
    return null;
  }

  private entry(id: number, scope: string): Entry | null {
    return this.db.query("SELECT * FROM entries WHERE id = ? AND scope = ?").get(id, scope) as Entry | null;
  }

  private async blobRequest(id: number, scope: string, req: Request, url: URL): Promise<Response> {
    const e = this.entry(id, scope);
    if (!e) return new Response("not found\n", { status: 404 });
    if (req.method === "PUT") {
      if (e.committed) return new Response("entry is committed\n", { status: 409 });
      const comp = url.searchParams.get("comp");
      if (comp === "block") {
        const blockId = url.searchParams.get("blockid") ?? "";
        if (!/^[A-Za-z0-9+/=_-]{1,128}$/.test(blockId)) throw new Error("invalid blockid");
        mkdirSync(this.blocks(id), { recursive: true });
        if (readdirSync(this.blocks(id)).length >= MAX_BLOCKS) throw new Error("too many blocks");
        await this.receive(req, join(this.blocks(id), Buffer.from(blockId).toString("hex")));
        return new Response(null, { status: 201 });
      }
      if (comp === "blocklist") {
        const xml = await req.text();
        const ids = [...xml.matchAll(/<(?:Latest|Committed|Uncommitted)>([^<]{1,128})<\//g)].map((x) => x[1]!);
        const parts = ids.map((b) => join(this.blocks(id), Buffer.from(b).toString("hex")));
        if (!ids.length || parts.some((p) => !existsSync(p))) throw new Error("unknown block in list");
        const total = parts.reduce((n, p) => n + statSync(p).size, 0);
        if (total > MAX_ENTRY_BYTES) throw new Error("entry too large");
        const w = Bun.file(this.blob(id)).writer();
        for (const p of parts) w.write(new Uint8Array(await Bun.file(p).arrayBuffer()));
        await w.end();
        rmSync(this.blocks(id), { recursive: true, force: true });
        return new Response(null, { status: 201 });
      }
      await this.receive(req, this.blob(id));
      return new Response(null, { status: 201 });
    }
    if (req.method !== "GET" && req.method !== "HEAD") return new Response("method not allowed\n", { status: 405 });
    if (!e.committed) return new Response("not found\n", { status: 404 });
    const file = Bun.file(this.blob(id));
    const size = file.size;
    const headers = { "Content-Type": "application/octet-stream", "Accept-Ranges": "bytes", "x-ms-blob-type": "BlockBlob" };
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get("x-ms-range") ?? req.headers.get("range") ?? "");
    if (range) {
      const start = Number(range[1]);
      const end = Math.min(range[2] ? Number(range[2]) : size - 1, size - 1);
      if (start > end) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
      const h = { ...headers, "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": String(end - start + 1) };
      return new Response(req.method === "HEAD" ? null : file.slice(start, end + 1), { status: 206, headers: h });
    }
    return new Response(req.method === "HEAD" ? null : file, { headers: { ...headers, "Content-Length": String(size) } });
  }

  /** Streams a request body to disk, refusing more than MAX_ENTRY_BYTES. */
  private async receive(req: Request, path: string): Promise<void> {
    if ((Number(req.headers.get("content-length")) || 0) > MAX_ENTRY_BYTES) throw new Error("entry too large");
    const w = Bun.file(path).writer();
    let n = 0;
    if (req.body) {
      for await (const chunk of req.body as unknown as AsyncIterable<Uint8Array>) {
        n += chunk.byteLength;
        if (n > MAX_ENTRY_BYTES) {
          await w.end();
          rmSync(path, { force: true });
          throw new Error("entry too large");
        }
        w.write(chunk);
      }
    }
    await w.end();
  }

  /** Deletes least-recently-used committed entries until the total fits; also drops stale uploads (>1 day). */
  evict(): void {
    const max = this.maxBytes();
    let total = this.stats().bytes;
    const lru = this.db.query("SELECT id, size, scope, key FROM entries WHERE committed = 1 ORDER BY last_used_at ASC, id ASC").all() as Entry[];
    for (const e of lru) {
      if (total <= max) break;
      this.remove(e.id);
      total -= e.size;
      this.d.log(`[ghaar] cache: evicted ${e.scope} ${e.key} (${e.size} bytes)`);
    }
    for (const s of this.db.query("SELECT id FROM entries WHERE committed = 0 AND created_at < ?").all(this.now() - 86_400_000) as Entry[]) this.remove(s.id);
  }

  private remove(id: number): void {
    rmSync(this.blob(id), { force: true });
    rmSync(this.blocks(id), { recursive: true, force: true });
    this.db.query("DELETE FROM entries WHERE id = ?").run(id);
  }
}

const RESULTS_VAR = Buffer.from("ACTIONS_RESULTS_URL", "utf16le");
/** Same length, so the assembly's string heap stays valid. */
const RESULTS_VAR_PATCHED = Buffer.from("GHAAR_RESULTS_URL__", "utf16le");

/**
 * The runner overwrites ACTIONS_RESULTS_URL in every action's environment with GitHub's value. Renaming the variable
 * it sets (one UTF-16 string in Runner.Worker.dll) lets the container's own ACTIONS_RESULTS_URL (the LAN cache) reach
 * actions instead. Patches the per-runner copy only. Returns whether the worker is (now) patched.
 */
export function patchResultsUrl(dll: string): boolean {
  if (!existsSync(dll)) return false;
  const b = readFileSync(dll);
  const at = b.indexOf(RESULTS_VAR);
  if (at < 0) return b.includes(RESULTS_VAR_PATCHED);
  RESULTS_VAR_PATCHED.copy(b, at);
  writeFileSync(dll, b);
  return true;
}
