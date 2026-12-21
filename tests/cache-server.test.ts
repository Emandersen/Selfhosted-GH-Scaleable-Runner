import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { CacheServer, cacheToken, MAX_ENTRY_BYTES, patchResultsUrl } from "../src/cache-server.ts";
import { tempDir } from "./helpers.ts";

const A = "a".repeat(32);
const B = "b".repeat(32);
const TOKENS: Record<string, string> = { [A]: "o/a", [B]: "o/b" };
/** A runner-side URL: the token is the host name. */
const at = (token: string, path: string) => `http://${token}.ghaar-cache:18080${path}`;

function setup(maxBytes = 1_000_000) {
  const clock = { now: 1_000 };
  const logs: string[] = [];
  const dir = tempDir();
  const max = { v: maxBytes };
  const s = new CacheServer({ dir, settings: () => ({ localCacheMaxGb: max.v / 1024 ** 3 }), scope: (t) => TOKENS[t] ?? null, log: (l) => logs.push(l), now: () => clock.now });
  const call = async (method: string, path: string, body?: BodyInit | object, headers: Record<string, string> = {}) => {
    const isJson = body !== undefined && typeof body === "object" && !(body instanceof Uint8Array);
    const url = new URL(path);
    const res = await s.handle(new Request(url, { method, headers: { ...(isJson ? { "content-type": "application/json" } : {}), ...headers }, body: isJson ? JSON.stringify(body) : (body as BodyInit) }), url);
    return res!;
  };
  const rpc = async (token: string, method: string, body: object) => (await call("POST", at(token, `/twirp/github.actions.results.api.v1.CacheService/${method}`), body)).json() as Promise<any>;
  const path = (u: string) => u;
  const save = async (token: string, key: string, data: string, version = "v1") => {
    const c = await rpc(token, "CreateCacheEntry", { key, version });
    expect(c.ok).toBe(true);
    expect((await call("PUT", path(c.signed_upload_url), new TextEncoder().encode(data), { "x-ms-blob-type": "BlockBlob" })).status).toBe(201);
    return rpc(token, "FinalizeCacheEntryUpload", { key, version, size_bytes: data.length });
  };
  return { s, call, rpc, path, save, clock, logs, dir, max };
}

describe("cache server (#21)", () => {
  test("reserve/upload/commit/lookup roundtrip", async () => {
    const c = setup();
    const fin = await c.save(A, "npm-linux-abc", "hello cache");
    expect(fin).toEqual({ ok: true, entry_id: expect.stringMatching(/^\d+$/) });
    // exact hit; download (plain + ranged + HEAD)
    const hit = await c.rpc(A, "GetCacheEntryDownloadURL", { key: "npm-linux-abc", version: "v1" });
    expect(hit).toMatchObject({ ok: true, matched_key: "npm-linux-abc" });
    expect(hit.signed_download_url).toStartWith(`http://${A}.ghaar-cache:18080/blob/`);
    expect(await (await c.call("GET", c.path(hit.signed_download_url))).text()).toBe("hello cache");
    const r = await c.call("GET", c.path(hit.signed_download_url), undefined, { "x-ms-range": "bytes=6-10" });
    expect(r.status).toBe(206);
    expect(r.headers.get("content-range")).toBe("bytes 6-10/11");
    expect(await r.text()).toBe("cache");
    expect(await (await c.call("GET", c.path(hit.signed_download_url), undefined, { range: "bytes=6-" })).text()).toBe("cache");
    expect((await c.call("GET", c.path(hit.signed_download_url), undefined, { range: "bytes=50-60" })).status).toBe(416);
    const head = await c.call("HEAD", c.path(hit.signed_download_url));
    expect(head.headers.get("content-length")).toBe("11");
    expect((await c.call("HEAD", c.path(hit.signed_download_url), undefined, { range: "bytes=0-1" })).status).toBe(206);
    // restore-key prefix match picks the newest; version must match; misses counted
    c.clock.now += 10;
    await c.save(A, "npm-linux-def", "newer");
    const pre = await c.rpc(A, "GetCacheEntryDownloadURL", { key: "npm-linux-zzz", restore_keys: ["nope-", "npm-linux-"], version: "v1" });
    expect(pre.matched_key).toBe("npm-linux-def");
    expect((await c.rpc(A, "GetCacheEntryDownloadURL", { key: "npm-linux-abc", version: "v2" })).ok).toBe(false);
    // LIKE wildcards in restore keys are literal
    expect((await c.rpc(A, "GetCacheEntryDownloadURL", { key: "x", restore_keys: ["npm%"], version: "v1" })).ok).toBe(false);
    expect(c.s.stats()).toMatchObject({ entries: 2, bytes: 16, hits: 2, misses: 2 });
    // a committed key+version is immutable
    expect((await c.rpc(A, "CreateCacheEntry", { key: "npm-linux-abc", version: "v1" })).ok).toBe(false);
    expect((await c.call("PUT", c.path(hit.signed_download_url), "x")).status).toBe(409);
    expect(c.logs.some((l) => l.includes("cache: saved o/a npm-linux-abc (11 bytes)"))).toBe(true);
  });

  test("block uploads (Put Block + Put Block List) assemble in list order", async () => {
    const c = setup();
    const res = await c.rpc(A, "CreateCacheEntry", { key: "big", version: "v1" });
    const u = new URL(res.signed_upload_url);
    const put = (q: string, body: string) => c.call("PUT", `${u.origin}${u.pathname}?${q}`, body);
    const id1 = btoa("block-1");
    const id2 = btoa("block-2");
    expect((await put(`comp=block&blockid=${encodeURIComponent(id2)}`, "world")).status).toBe(201);
    expect((await put(`comp=block&blockid=${encodeURIComponent(id1)}`, "hello ")).status).toBe(201);
    expect((await put("comp=blocklist", `<?xml version="1.0"?><BlockList><Latest>${id1}</Latest><Latest>${id2}</Latest></BlockList>`)).status).toBe(201);
    await c.rpc(A, "FinalizeCacheEntryUpload", { key: "big", version: "v1" });
    const dl = await c.rpc(A, "GetCacheEntryDownloadURL", { key: "big", version: "v1" });
    expect(await (await c.call("GET", c.path(dl.signed_download_url))).text()).toBe("hello world");
    expect(readdirSync(join(c.dir, "blobs")).some((n) => n.endsWith(".blocks"))).toBe(false);
    // unknown block id / bad block id / empty list → 400
    const res2 = await c.rpc(A, "CreateCacheEntry", { key: "big2", version: "v1" });
    const u2 = res2.signed_upload_url;
    expect((await c.call("PUT", `${u2}?comp=blocklist`, "<BlockList><Latest>bm9wZQ==</Latest></BlockList>")).status).toBe(400);
    expect((await c.call("PUT", `${u2}?comp=blocklist`, "<BlockList></BlockList>")).status).toBe(400);
    expect((await c.call("PUT", `${u2}?comp=block&blockid=${encodeURIComponent("../../x")}`, "x")).status).toBe(400);
    // finalize before any upload → ok:false
    expect((await c.rpc(A, "FinalizeCacheEntryUpload", { key: "big2", version: "v1" })).ok).toBe(false);
  });

  test("LRU eviction respects size cap", async () => {
    const c = setup(25);
    await c.save(A, "k1", "1234567890"); // 10
    c.clock.now += 1;
    await c.save(A, "k2", "1234567890"); // 20
    c.clock.now += 1;
    // touching k1 makes k2 the least recently used
    await c.rpc(A, "GetCacheEntryDownloadURL", { key: "k1", version: "v1" });
    c.clock.now += 1;
    await c.save(A, "k3", "1234567890"); // 30 > 25 → evict k2
    const keys = async (k: string) => (await c.rpc(A, "GetCacheEntryDownloadURL", { key: k, version: "v1" })).ok;
    expect([await keys("k1"), await keys("k2"), await keys("k3")]).toEqual([true, false, true]);
    expect(c.s.stats().bytes).toBe(20);
    expect(c.logs.some((l) => l.includes("cache: evicted o/a k2"))).toBe(true);
    // cap lowered → evicts down to it; stale unfinished uploads (> 1 day) are dropped too
    await c.rpc(A, "CreateCacheEntry", { key: "abandoned", version: "v1" });
    c.clock.now += 2 * 86_400_000;
    c.max.v = 10;
    c.s.evict();
    expect(c.s.stats()).toMatchObject({ entries: 1, bytes: 10 });
    expect(await keys("k3")).toBe(true); // most recently used survives
  });

  test("security: scopes isolate repos; unknown tokens, oversized or malformed requests are refused", async () => {
    const c = setup();
    await c.save(A, "secret-key", "repo a data");
    const a = await c.rpc(A, "GetCacheEntryDownloadURL", { key: "secret-key", version: "v1" });
    // repo B can neither find nor fetch repo A's entry, nor overwrite it
    expect((await c.rpc(B, "GetCacheEntryDownloadURL", { key: "secret-key", version: "v1" })).ok).toBe(false);
    const stolen = c.path(a.signed_download_url).replace(A, B);
    expect((await c.call("GET", stolen)).status).toBe(404);
    expect((await c.call("PUT", stolen, "poison")).status).toBe(404);
    // B can save the same key in its own scope without touching A's
    await c.save(B, "secret-key", "repo b data");
    expect(await (await c.call("GET", c.path(a.signed_download_url))).text()).toBe("repo a data");
    // unknown / short tokens, other paths
    expect((await c.call("POST", at("c".repeat(32), "/twirp/github.actions.results.api.v1.CacheService/CreateCacheEntry"), { key: "k", version: "v" })).status).toBe(404);
    for (const host of ["ghaar.lan", "short.ghaar-cache", `${A}.ghaar-cache.evil.com`, `x${A}.ghaar-cache`, `${"g".repeat(32)}.ghaar-cache`]) {
      expect(await c.s.handle(new Request(`http://${host}/blob/1`), new URL(`http://${host}/blob/1`))).toBeNull(); // not a runner token host
    }
    expect(cacheToken(`${A.toUpperCase()}.GHAAR-CACHE:8080`)).toBe(A);
    expect(cacheToken(null)).toBeNull();
    expect((await c.call("GET", at(A, "/blob/%2e%2e%2f%2e%2e%2fetc%2fpasswd"))).status).toBe(404); // encoded traversal stays ours, refused
    expect((await c.call("GET", at(A, "/nothing"))).status).toBe(404);
    expect((await c.call("DELETE", c.path(a.signed_download_url))).status).toBe(405);
    expect((await c.rpc(A, "DeleteCacheEntry", { key: "k", version: "v" })).code).toBe("not_found");
    // invalid keys / versions
    for (const body of [{ key: "", version: "v" }, { key: "a,b", version: "v" }, { key: "k".repeat(513), version: "v" }, { key: "k", version: "" }, { key: "k", version: "v".repeat(513) }]) {
      expect((await c.call("POST", at(A, "/twirp/github.actions.results.api.v1.CacheService/CreateCacheEntry"), body)).status).toBe(400);
    }
    expect((await c.call("POST", at(A, "/twirp/github.actions.results.api.v1.CacheService/CreateCacheEntry"), "{not json", { "content-type": "application/json" })).status).toBe(400);
    expect((await c.call("POST", at(A, "/twirp/github.actions.results.api.v1.CacheService/CreateCacheEntry"), { key: "k", version: "v" }, { "content-length": String(10 ** 6) })).status).toBe(400);
    // oversized upload by header, and uncommitted downloads
    const big = await c.rpc(A, "CreateCacheEntry", { key: "huge", version: "v1" });
    expect((await c.call("PUT", c.path(big.signed_upload_url), "x", { "content-length": String(MAX_ENTRY_BYTES + 1) })).status).toBe(400);
    expect((await c.call("GET", c.path(big.signed_upload_url))).status).toBe(404);
    // empty body upload is a valid (empty) entry
    expect((await c.call("PUT", c.path(big.signed_upload_url))).status).toBe(201);
    expect(existsSync(join(c.dir, "index.sqlite"))).toBe(true);
    c.s.close();
  });
});

describe("runner patch (#21)", () => {
  test("patchResultsUrl renames the one ACTIONS_RESULTS_URL string in place; idempotent; unknown builds untouched", async () => {
    const dir = tempDir();
    const dll = join(dir, "Runner.Worker.dll");
    const { writeFileSync, readFileSync } = await import("node:fs");
    const body = Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from("ACTIONS_RESULTS_URL", "utf16le"), Buffer.from("ACTIONS_CACHE_URL", "utf16le")]);
    writeFileSync(dll, body);
    expect(patchResultsUrl(dll)).toBe(true);
    const after = readFileSync(dll);
    expect(after.length).toBe(body.length);
    expect(after.includes(Buffer.from("ACTIONS_RESULTS_URL", "utf16le"))).toBe(false);
    expect(after.includes(Buffer.from("GHAAR_RESULTS_URL__", "utf16le"))).toBe(true);
    expect(after.includes(Buffer.from("ACTIONS_CACHE_URL", "utf16le"))).toBe(true);
    expect(patchResultsUrl(dll)).toBe(true); // already patched
    writeFileSync(dll, Buffer.from("something else"));
    expect(patchResultsUrl(dll)).toBe(false);
    expect(patchResultsUrl(join(dir, "missing.dll"))).toBe(false);
  });
});
