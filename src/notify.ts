/**
 * Notification routing (#88): which channels an alert goes to (by severity and target), quiet hours, grouping
 * of same-kind alerts and temporary mutes, with a log of what was delivered where.
 */
import { CHANNELS, type Alert, type Channel } from "./alerts.ts";

export interface Route {
  severity: string | null;
  target: string | null;
  channels: Channel[];
}

/** `error = discord, ntfy; acme/* warning = slack` → rules; the first match wins. Throws on bad input. */
export function parseRoutes(v: string): Route[] {
  return v
    .split(";")
    .map((r) => r.trim())
    .filter(Boolean)
    .map((r) => {
      const [lhs, rhs] = r.split("=").map((x) => x?.trim() ?? "");
      const channels = (rhs ?? "").split(",").map((c) => c.trim()).filter(Boolean) as Channel[];
      if (!channels.length || channels.some((c) => !CHANNELS.includes(c))) throw new Error(`alertRoutes: "${r}" needs channels from ${CHANNELS.join(", ")}`);
      let severity: string | null = null;
      let target: string | null = null;
      for (const tok of lhs!.split(/\s+/).filter(Boolean)) {
        if (["info", "warning", "error"].includes(tok)) severity = tok;
        else if (/^[\w.*/-]+$/.test(tok)) target = tok;
        else throw new Error(`alertRoutes: can't read "${tok}" in "${r}"`);
      }
      return { severity, target, channels };
    });
}

/** "22:00-07:00" (UTC) → minutes [from, to); blank = none. Throws on bad input. */
export function parseQuiet(v: string): [number, number] | null {
  if (!v.trim()) return null;
  const m = /^(\d\d):(\d\d)-(\d\d):(\d\d)$/.exec(v.trim());
  if (!m || Number(m[1]) > 23 || Number(m[3]) > 23 || Number(m[2]) > 59 || Number(m[4]) > 59) throw new Error('alertQuietHours must look like "22:00-07:00" (UTC)');
  return [Number(m[1]) * 60 + Number(m[2]), Number(m[3]) * 60 + Number(m[4])];
}

/** Glob match where * matches anything (target names contain no other special characters we care about). */
function glob(pattern: string, s: string): boolean {
  const parts = pattern.split("*");
  if (parts.length === 1) return pattern === s;
  if (!s.startsWith(parts[0]!) || !s.endsWith(parts.at(-1)!)) return false;
  let at = parts[0]!.length;
  for (const mid of parts.slice(1, -1)) {
    const k = s.indexOf(mid, at);
    if (k < 0) return false;
    at = k + mid.length;
  }
  return at <= s.length - parts.at(-1)!.length;
}
const targetOf = (a: Alert) => a.fields?.find((f) => f.name === "target")?.value ?? "";
/** Alerts of one kind share the part of the title before ':' (e.g. "Job failed"). */
export const kindOf = (a: Alert) => a.title.split(":")[0]!.trim();

export interface Delivery {
  at: number;
  title: string;
  severity: string;
  channels: Channel[] | "all";
  errors: string[];
  note: string;
}

export interface NotifierDeps {
  settings: () => { alertRoutes: string; alertQuietHours: string };
  send: (a: Alert, channels?: Channel[]) => Promise<string[]>;
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  groupMs?: number;
}

export class Notifier {
  readonly log: Delivery[] = [];
  readonly mutes = new Map<string, number>();
  private groups = new Map<string, Alert[]>();
  private now: () => number;

  constructor(private d: NotifierDeps) {
    this.now = d.now ?? Date.now;
  }

  /** Mutes non-error alerts of a kind for a while. */
  mute(kind: string, minutes: number): void {
    this.mutes.set(kind, this.now() + minutes * 60_000);
  }

  /** Returns the delivery errors ("channel: reason"); none when muted, held for quiet hours or grouped. */
  async notify(a: Alert): Promise<string[]> {
    const sev = a.severity ?? "warning";
    const kind = kindOf(a);
    if (sev !== "error" && (this.mutes.get(kind) ?? 0) > this.now()) return this.record(a, [], [], "muted"), [];
    const quiet = parseQuiet(this.d.settings().alertQuietHours);
    const min = new Date(this.now()).getUTCHours() * 60 + new Date(this.now()).getUTCMinutes();
    if (sev !== "error" && quiet && (quiet[0] <= quiet[1] ? min >= quiet[0] && min < quiet[1] : min >= quiet[0] || min < quiet[1])) return this.record(a, [], [], "quiet hours"), [];
    const pending = this.groups.get(kind);
    if (pending) {
      pending.push(a);
      return this.record(a, [], [], "grouped"), [];
    }
    this.groups.set(kind, []);
    (this.d.setTimeout ?? setTimeout)(this.flush.bind(this, kind), this.d.groupMs ?? 120_000);
    return this.deliver(a, "");
  }

  /** End of a grouping window: one summary for everything held back. */
  async flush(kind: string): Promise<void> {
    const held = this.groups.get(kind) ?? [];
    this.groups.delete(kind);
    if (!held.length) return;
    const worst = held.some((x) => x.severity === "error") ? "error" : held.some((x) => (x.severity ?? "warning") === "warning") ? "warning" : "info";
    void (await this.deliver({ title: `${kind}: ${held.length} more`, message: held.map((x) => `• ${x.title}`).join("\\n").slice(0, 3500), severity: worst, fields: held[0]!.fields?.filter((f) => f.name === "target") }, `summary of ${held.length}`));
  }

  private async deliver(a: Alert, note: string): Promise<string[]> {
    const route = parseRoutes(this.d.settings().alertRoutes).find((r) => (!r.severity || r.severity === (a.severity ?? "warning")) && (!r.target || glob(r.target, targetOf(a))));
    const errors = await this.d.send(a, route?.channels);
    this.record(a, route ? route.channels : "all", errors, note);
    return errors;
  }

  private record(a: Alert, channels: Channel[] | "all", errors: string[], note: string): void {
    this.log.unshift({ at: this.now(), title: a.title, severity: a.severity ?? "warning", channels, errors, note });
    this.log.length = Math.min(this.log.length, 100);
  }
}
