import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { EnergiDataService, EntsoE, entsoeToken, holdReason, parseEnergiDataService, parseEntsoE, PriceFeed, refreshPrices, type PriceProvider } from "../src/energy.ts";
import { FakeFetch, jsonRes } from "./helpers.ts";

const fixture = (f: string) => Bun.file(join(import.meta.dir, "fixtures", f));
const H = 3600_000;

describe("price sources (#57)", () => {
  test("parses Energi Data Service DK1 response", async () => {
    // recorded live 2026-12-21 from api.energidataservice.dk/dataset/DayAheadPrices (15-minute slots)
    const body = await fixture("eds-dk1.json").json();
    const pts = parseEnergiDataService(body);
    expect(pts).toHaveLength(10);
    expect(pts[0]).toEqual({ start: Date.parse("2026-12-21T07:45:00Z"), end: Date.parse("2026-12-21T08:00:00Z"), eurPerMwh: 218 });
    expect(pts[1]!.start - pts[0]!.start).toBe(15 * 60_000);
    // nulls and garbage are skipped
    expect(parseEnergiDataService({ records: [{ TimeUTC: "x", DayAheadPriceEUR: 1 }, { TimeUTC: "2026-12-21T07:45:00", DayAheadPriceEUR: null }] })).toEqual([]);
    expect(parseEnergiDataService({})).toEqual([]);
    // the provider asks for the zone and window, and reports HTTP errors
    const f = new FakeFetch().on("GET", /DayAheadPrices/, () => jsonRes(body));
    const eds = new EnergiDataService(f.fn, "https://eds");
    expect(eds.handles("DK1") && eds.handles("DK2") && !eds.handles("DE_LU")).toBe(true);
    expect(await eds.fetch("DK1", Date.parse("2026-12-21T07:00:00Z"), Date.parse("2026-12-22T07:00:00Z"))).toHaveLength(10);
    const q = new URL(f.calls[0]!.url).searchParams;
    expect(JSON.parse(q.get("filter")!)).toEqual({ PriceArea: ["DK1"] });
    expect(q.get("start")).toBe("2026-12-21T07:00");
    const down = new EnergiDataService(new FakeFetch().on("GET", /./, () => jsonRes({}, 503)).fn);
    await expect(down.fetch("DK1", 0, 1)).rejects.toThrow("Energi Data Service: HTTP 503");
  });

  test("parses ENTSO-E day-ahead XML", async () => {
    const pts = parseEntsoE(await fixture("entsoe-a44.xml").text());
    const t = (s: string) => Date.parse(s);
    expect(pts).toEqual([
      { start: t("2026-12-21T23:00Z"), end: t("2026-12-21T23:15Z"), eurPerMwh: 95.12 },
      { start: t("2026-12-21T23:15Z"), end: t("2026-12-21T23:30Z"), eurPerMwh: -3.5 }, // negative prices happen
      { start: t("2026-12-21T23:45Z"), end: t("2026-12-22T00:00Z"), eurPerMwh: 80 }, // position 3 omitted (same as before)
      { start: t("2026-12-22T00:00Z"), end: t("2026-12-22T01:00Z"), eurPerMwh: 70 },
    ]);
    expect(parseEntsoE("<Period><timeInterval><start>2026-01-01T00:00Z</start></timeInterval><resolution>P1Y</resolution></Period>")).toEqual([]);
    expect(parseEntsoE("<Period><timeInterval><start>2026-01-01T00:00Z</start></timeInterval><resolution>PT60M</resolution><Point><position>0</position><price.amount>1</price.amount></Point><Point><position>1</position><price.amount>x</price.amount></Point></Period>")).toEqual([]);
    expect(parseEntsoE("")).toEqual([]);
    // the provider: needs a token, maps zones to EIC codes, formats the period
    let token = "";
    const f = new FakeFetch().on("GET", /entsoe/, async () => new Response(await fixture("entsoe-a44.xml").text()));
    const e = new EntsoE(f.fn, () => token, "https://entsoe/api");
    expect(e.handles("DE_LU")).toBe(false); // no token yet
    token = "tok";
    expect(e.handles("DE_LU")).toBe(true);
    expect(e.handles("MARS")).toBe(false);
    expect(await e.fetch("DE_LU", Date.parse("2026-12-21T23:00:00Z"), Date.parse("2026-12-22T01:00:00Z"))).toHaveLength(4);
    expect(Object.fromEntries(new URL(f.calls[0]!.url).searchParams)).toEqual({ securityToken: "tok", documentType: "A44", in_Domain: "10Y1001A1001A82H", out_Domain: "10Y1001A1001A82H", periodStart: "202612212300", periodEnd: "202612220100" });
    await expect(new EntsoE(new FakeFetch().on("GET", /./, () => jsonRes({}, 401)).fn, () => "t").fetch("FR", 0, 1)).rejects.toThrow("ENTSO-E: HTTP 401");
    expect(entsoeToken({ getSettings: () => ({ priceZone: "", entsoeToken: "x" }) })).toBe("x");
  });

  test("price source down never holds jobs", async () => {
    let now = Date.parse("2026-12-21T10:05:00Z");
    let fail = false;
    const p: PriceProvider = {
      name: "test",
      handles: (z) => z === "DK1",
      fetch: async () => {
        if (fail) throw new Error("test: HTTP 500");
        return [0, 1, 2, 3].map((h) => ({ start: Date.parse("2026-12-21T10:00:00Z") + h * H, end: Date.parse("2026-12-21T10:00:00Z") + (h + 1) * H, eurPerMwh: [300, 250, 80, 400][h]! }));
      },
    };
    const feed = new PriceFeed([p], () => now);
    const policy = { zone: "DK1", maxEurPerMwh: 100, maxDelayMin: 120 };
    // never fetched → unknown → no hold
    expect(feed.current("DK1")).toBeNull();
    expect(holdReason(policy, feed.current("DK1"), now, now)).toBeNull();
    await feed.refresh("DK1");
    expect(feed.current("DK1")).toBe(300);
    expect(holdReason(policy, 300, now, now)).toBe("power 300 €/MWh > 100 (DK1)");
    expect(feed.nextAtOrBelow("DK1", 100)).toBe(Date.parse("2026-12-21T12:00:00Z"));
    expect(feed.nextAtOrBelow("DK1", 10)).toBeNull();
    expect(feed.curve("DK1").map((c) => c.eurPerMwh)).toEqual([300, 250, 80, 400]);
    // the API goes down: old data is kept while fresh, the error is reported...
    fail = true;
    now += H;
    await feed.refresh("DK1");
    expect(feed.lastError).toBe("test: HTTP 500");
    expect(feed.current("DK1")).toBe(250);
    // ...and once it's stale (3 h), the price is unknown: nothing is held
    now += 3 * H;
    expect(feed.current("DK1")).toBeNull();
    expect(holdReason(policy, feed.current("DK1"), now - 10_000, now)).toBeNull();
    expect(feed.curve("DK1")).toEqual([]);
    expect(feed.nextAtOrBelow("DK1", 100)).toBeNull();
    // a zone nobody serves, or a different zone than fetched → unknown; blank zone clears
    await feed.refresh("XX");
    expect(feed.lastError).toBe("no price source for zone XX");
    expect(feed.current("DK2")).toBeNull();
    await refreshPrices(feed, { getSettings: () => ({ priceZone: "", entsoeToken: "" }) });
    expect(feed.current("DK1")).toBeNull();
    // ensure(): fetches a newly set zone right away, never twice at once, retries failures after 5 min
    fail = false;
    const calls: number[] = [];
    const g = new PriceFeed([{ ...p, fetch: async (z, a, b) => (calls.push(now), p.fetch(z, a, b)) }], () => now);
    expect(g.ensure("")).toBeNull();
    const first = g.ensure("DK1");
    expect(g.ensure("DK1")).toBeNull(); // in flight
    await first;
    expect(g.ensure("DK1")).toBeNull(); // has data
    expect(calls).toHaveLength(1);
    fail = true;
    await g.ensure("XX"); // unknown zone: attempted, nothing to fetch
    expect(g.ensure("XX")).toBeNull(); // within 5 min
    now += 5 * 60_000;
    expect(g.ensure("XX")).not.toBeNull();
    // policy: off, cheap, and the max delay always win over price
    expect(holdReason({ ...policy, zone: "" }, 999, now, now)).toBeNull();
    expect(holdReason(policy, 100, now, now)).toBeNull();
    expect(holdReason(policy, 999, now - 120 * 60_000, now)).toBeNull();
  });
});
