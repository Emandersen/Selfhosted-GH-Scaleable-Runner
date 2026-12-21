/**
 * Electricity-price aware scheduling (#57): hold deferrable jobs while day-ahead power is expensive.
 *
 * Providers turn a bidding zone into price points (EUR/MWh): Energi Data Service for DK1/DK2 (free, no key) and
 * ENTSO-E for EU zones (free token). Anything implementing PriceProvider plugs in without scheduler changes.
 * Fail-safe: no fresh prices (API down, unknown zone, no token) ⇒ nothing is ever held.
 */
import type { FetchFn } from "./github.ts";

export interface PricePoint {
  start: number;
  end: number;
  /** EUR per MWh, day-ahead spot. */
  eurPerMwh: number;
}

export interface PriceProvider {
  readonly name: string;
  handles(zone: string): boolean;
  fetch(zone: string, from: number, to: number): Promise<PricePoint[]>;
}

const QUARTER = 15 * 60_000;

/** Energi Data Service DayAheadPrices (api.energidataservice.dk), zones DK1/DK2. */
export class EnergiDataService implements PriceProvider {
  readonly name = "Energi Data Service";
  constructor(
    private fetchFn: FetchFn,
    private base = "https://api.energidataservice.dk",
  ) {}

  handles(zone: string): boolean {
    return zone === "DK1" || zone === "DK2";
  }

  async fetch(zone: string, from: number, to: number): Promise<PricePoint[]> {
    const q = new URLSearchParams({
      filter: JSON.stringify({ PriceArea: [zone] }),
      start: new Date(from).toISOString().slice(0, 16),
      end: new Date(to).toISOString().slice(0, 16),
      sort: "TimeUTC asc",
      limit: "1000",
    });
    const r = await this.fetchFn(`${this.base}/dataset/DayAheadPrices?${q}`, { headers: { Accept: "application/json", "User-Agent": "ghaar" } });
    if (!r.ok) throw new Error(`${this.name}: HTTP ${r.status}`);
    return parseEnergiDataService(await r.json());
  }
}

export function parseEnergiDataService(body: unknown): PricePoint[] {
  const records = (body as { records?: { TimeUTC: string; DayAheadPriceEUR: number | null }[] }).records ?? [];
  return records
    .filter((x) => typeof x.DayAheadPriceEUR === "number")
    .map((x) => {
      const start = Date.parse(`${x.TimeUTC}Z`);
      return { start, end: start + QUARTER, eurPerMwh: x.DayAheadPriceEUR! };
    })
    .filter((p) => Number.isFinite(p.start));
}

/** ENTSO-E area codes (EIC) for the zones GHAAR knows; more can be added without touching the scheduler. */
export const ENTSOE_ZONES: Record<string, string> = {
  DK1: "10YDK-1--------W",
  DK2: "10YDK-2--------M",
  DE_LU: "10Y1001A1001A82H",
  NL: "10YNL----------L",
  BE: "10YBE----------2",
  FR: "10YFR-RTE------C",
  AT: "10YAT-APG------L",
  PL: "10YPL-AREA-----S",
  SE3: "10Y1001A1001A46L",
  SE4: "10Y1001A1001A47J",
  NO1: "10YNO-1--------2",
  FI: "10YFI-1--------U",
  ES: "10YES-REE------0",
  PT: "10YPT-REN------W",
  IT_NORD: "10Y1001A1001A73I",
};

/** ENTSO-E Transparency Platform day-ahead prices (documentType A44). Needs a (free) security token. */
export class EntsoE implements PriceProvider {
  readonly name = "ENTSO-E";
  constructor(
    private fetchFn: FetchFn,
    private token: () => string,
    private base = "https://web-api.tp.entsoe.eu/api",
  ) {}

  handles(zone: string): boolean {
    return zone in ENTSOE_ZONES && !!this.token();
  }

  async fetch(zone: string, from: number, to: number): Promise<PricePoint[]> {
    const fmt = (t: number) => new Date(t).toISOString().replace(/[-:T]/g, "").slice(0, 12);
    const eic = ENTSOE_ZONES[zone]!;
    const q = new URLSearchParams({ securityToken: this.token(), documentType: "A44", in_Domain: eic, out_Domain: eic, periodStart: fmt(from), periodEnd: fmt(to) });
    const r = await this.fetchFn(`${this.base}?${q}`, { headers: { "User-Agent": "ghaar" } });
    if (!r.ok) throw new Error(`${this.name}: HTTP ${r.status}`);
    return parseEntsoE(await r.text());
  }
}

const RESOLUTION_MS: Record<string, number> = { PT15M: QUARTER, PT30M: 2 * QUARTER, PT60M: 4 * QUARTER };

/** Day-ahead price XML (Publication_MarketDocument): every Period's points, positions 1-based from its start. */
export function parseEntsoE(xml: string): PricePoint[] {
  const out: PricePoint[] = [];
  for (const period of xml.match(/<Period>[\s\S]*?<\/Period>/g) ?? []) {
    const start = Date.parse(/<timeInterval>\s*<start>([^<]+)<\/start>/.exec(period)?.[1] ?? "");
    const step = RESOLUTION_MS[/<resolution>([^<]+)<\/resolution>/.exec(period)?.[1] ?? ""];
    if (!Number.isFinite(start) || !step) continue;
    for (const pt of period.match(/<Point>[\s\S]*?<\/Point>/g) ?? []) {
      const pos = Number(/<position>(\d+)<\/position>/.exec(pt)?.[1]);
      const price = Number(/<price\.amount>(-?[\d.]+)<\/price\.amount>/.exec(pt)?.[1]);
      if (!pos || !Number.isFinite(price)) continue;
      const s = start + (pos - 1) * step;
      out.push({ start: s, end: s + step, eurPerMwh: price });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

export interface EnergyPolicy {
  /** Bidding zone, e.g. DK1; blank = off. */
  zone: string;
  /** Hold deferrable jobs while the price is above this (EUR/MWh). */
  maxEurPerMwh: number;
  /** ...but never longer than this. */
  maxDelayMin: number;
}

/** How fresh prices must be to act on them; older ⇒ treated as unknown (never hold). */
const STALE_MS = 3 * 3600_000;

export class PriceFeed {
  private points: PricePoint[] = [];
  private fetchedAt = 0;
  private zone = "";
  lastError: string | null = null;

  constructor(
    private providers: PriceProvider[],
    private now: () => number = Date.now,
  ) {}

  /** Fetches the next ~36 h for the zone (call hourly). Errors keep the old data and are reported. */
  async refresh(zone: string): Promise<void> {
    if (!zone) {
      this.points = [];
      this.zone = "";
      return;
    }
    const p = this.providers.find((x) => x.handles(zone));
    if (!p) {
      this.lastError = `no price source for zone ${zone}`;
      return;
    }
    const now = this.now();
    try {
      this.points = await p.fetch(zone, now - 3600_000, now + 36 * 3600_000);
      this.fetchedAt = now;
      this.zone = zone;
      this.lastError = null;
    } catch (e) {
      this.lastError = (e as Error).message;
    }
  }

  private pending: Promise<void> | null = null;
  private attemptedAt = new Map<string, number>();

  /**
   * Fetches now if the zone has no data yet (e.g. it was just set in Settings); failed attempts retry after 5 min.
   * Cheap to call on every poll.
   */
  ensure(zone: string): Promise<void> | null {
    if (!zone || zone === this.zone || this.pending) return null;
    if (this.now() - (this.attemptedAt.get(zone) ?? -Infinity) < 5 * 60_000) return null;
    this.attemptedAt.set(zone, this.now());
    this.pending = this.refresh(zone).finally(() => (this.pending = null));
    return this.pending;
  }

  /** The price right now, or null when unknown or stale (⇒ never hold). */
  current(zone: string): number | null {
    if (zone !== this.zone || this.now() - this.fetchedAt > STALE_MS) return null;
    const t = this.now();
    return this.points.find((p) => p.start <= t && t < p.end)?.eurPerMwh ?? null;
  }

  /** When the price next drops to or below `max`, or null if not within the known curve. */
  nextAtOrBelow(zone: string, max: number): number | null {
    if (this.current(zone) === null) return null;
    const t = this.now();
    return this.points.find((p) => p.end > t && p.eurPerMwh <= max)?.start ?? null;
  }

  /** Hourly averages from the current hour for the dashboard. */
  curve(zone: string, hours = 24): { start: number; eurPerMwh: number }[] {
    if (this.current(zone) === null) return [];
    const from = Math.floor(this.now() / 3600_000) * 3600_000;
    const out: { start: number; eurPerMwh: number }[] = [];
    for (let h = 0; h < hours; h++) {
      const s = from + h * 3600_000;
      const ps = this.points.filter((p) => p.start >= s && p.start < s + 3600_000);
      if (ps.length) out.push({ start: s, eurPerMwh: Math.round((ps.reduce((n, p) => n + p.eurPerMwh, 0) / ps.length) * 10) / 10 });
    }
    return out;
  }
}

/**
 * Whether to hold a deferrable job first seen at `since`: only while the price is known and above the limit, and
 * never past the max delay. Returns the reason (for the dashboard) or null to run it.
 */
export function holdReason(policy: EnergyPolicy, price: number | null, since: number, now: number): string | null {
  if (!policy.zone || price === null || price <= policy.maxEurPerMwh) return null;
  if (now - since >= policy.maxDelayMin * 60_000) return null;
  return `power ${Math.round(price)} €/MWh > ${policy.maxEurPerMwh} (${policy.zone})`;
}

type SettingsSource = { getSettings(): { priceZone: string; entsoeToken: string } };

/** The ENTSO-E token from a store (bindable, so main.ts needs no closure). */
export function entsoeToken(store: SettingsSource): string {
  return store.getSettings().entsoeToken;
}

/** Refreshes the feed for the configured zone (bindable for the hourly timer). */
export function refreshPrices(feed: PriceFeed, store: SettingsSource): Promise<void> {
  return feed.refresh(store.getSettings().priceZone);
}
