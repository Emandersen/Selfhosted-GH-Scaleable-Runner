/**
 * Maintenance windows (#37): drain automatically some minutes before a planned window and resume after it.
 * Spec: windows separated by `;`, each `<days> HH:MM-HH:MM` in UTC, days = `daily`, `Mon`, `Mon-Fri` or
 * `Sat,Sun`. A window may cross midnight (`Sun 23:30-01:00`).
 */
import type { Alert } from "./alerts.ts";
import type { LogBus } from "./logs.ts";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const DAY_MS = 24 * 3600 * 1000;
const TICK_MS = 30_000;

export interface MaintenanceWindow {
  /** Weekdays (0 = Sunday) the window starts on. */
  days: number[];
  /** Minutes after UTC midnight. */
  start: number;
  /** Length in minutes. */
  minutes: number;
}

function day(s: string): number {
  const i = DAYS.indexOf(s.toLowerCase().slice(0, 3));
  if (i < 0 || s.length < 3) throw new Error(`unknown day "${s}"`);
  return i;
}

function parseDays(s: string): number[] {
  if (s.toLowerCase() === "daily" || s === "*") return [0, 1, 2, 3, 4, 5, 6];
  const out = new Set<number>();
  for (const part of s.split(",")) {
    const [a, b] = part.split("-");
    if (b === undefined) {
      out.add(day(a!));
      continue;
    }
    // Mon-Fri, or a wrapping range like Fri-Mon
    for (let d = day(a!), end = day(b); ; d = (d + 1) % 7) {
      out.add(d);
      if (d === end) break;
    }
  }
  return [...out].sort();
}

function minutes(s: string): number {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(s);
  if (!m) throw new Error(`invalid time "${s}" (use HH:MM, UTC)`);
  return Number(m[1]) * 60 + Number(m[2]);
}

/** Parses a window spec; throws a readable error. Blank = no windows. */
export function parseWindows(spec: string): MaintenanceWindow[] {
  return spec
    .split(";")
    .map((w) => w.trim())
    .filter(Boolean)
    .map((w) => {
      const m = /^(\S+)\s+(\S+)-(\S+)$/.exec(w);
      if (!m) throw new Error(`invalid maintenance window "${w}" (e.g. "Sun 03:00-05:00")`);
      const start = minutes(m[2]!);
      const end = minutes(m[3]!);
      if (start === end) throw new Error(`maintenance window "${w}" is empty`);
      return { days: parseDays(m[1]!), start, minutes: (end - start + 1440) % 1440 };
    });
}

export interface WindowState {
  /** upcoming: inside the lead time (already draining) · active: inside the window */
  phase: "upcoming" | "active";
  start: number;
  end: number;
}

/** The window `now` falls in (counting `leadMin` before its start), if any. */
export function currentWindow(windows: MaintenanceWindow[], now: number, leadMin: number): WindowState | null {
  const midnight = Math.floor(now / DAY_MS) * DAY_MS;
  for (const w of windows) {
    // A window that started yesterday may still be running; one starting tomorrow may be within lead time.
    for (const offset of [-1, 0, 1]) {
      const dayStart = midnight + offset * DAY_MS;
      if (!w.days.includes(new Date(dayStart).getUTCDay())) continue;
      const start = dayStart + w.start * 60_000;
      const end = start + w.minutes * 60_000;
      if (now >= start - leadMin * 60_000 && now < end) return { phase: now >= start ? "active" : "upcoming", start, end };
    }
  }
  return null;
}

export interface MaintenanceDeps {
  orch: { draining: boolean; drain(): Promise<void>; resume(): void };
  settings: () => { maintenanceWindows: string; maintenanceLeadMinutes: number };
  logs: LogBus;
  alert: (a: Alert) => Promise<unknown>;
  now?: () => number;
}

export class Maintenance {
  /** The window we drained for (by start time); null when we didn't drain. */
  private drainedFor: number | null = null;
  /** A window the operator resumed during: leave it alone. */
  private overridden: number | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private now: () => number;

  constructor(private d: MaintenanceDeps) {
    this.now = d.now ?? Date.now;
  }

  start(): void {
    this.timer ??= setInterval(this.tick.bind(this), TICK_MS);
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  state(): WindowState | null {
    const s = this.d.settings();
    try {
      return currentWindow(parseWindows(s.maintenanceWindows), this.now(), s.maintenanceLeadMinutes);
    } catch {
      return null; // validated on save; a bad env value just means no windows
    }
  }

  async tick(): Promise<void> {
    const w = this.state();
    if (this.drainedFor !== null && !this.d.orch.draining) {
      // Resumed by hand mid-window: don't fight the operator.
      this.overridden = this.drainedFor;
      this.drainedFor = null;
    }
    if (w && this.drainedFor === null && this.overridden !== w.start && !this.d.orch.draining) {
      this.drainedFor = w.start;
      await this.d.orch.drain();
      const msg = `maintenance window ${new Date(w.start).toISOString()} – ${new Date(w.end).toISOString()}: draining`;
      this.d.logs.publish("orchestrator", `[ghaar] ${msg}`);
      await this.d.alert({ title: "Maintenance: draining", message: msg });
    } else if (!w && this.drainedFor !== null) {
      this.drainedFor = null;
      this.d.orch.resume();
      this.d.logs.publish("orchestrator", "[ghaar] maintenance window over: resumed");
      await this.d.alert({ title: "Maintenance: resumed", message: "maintenance window over; dispatching again" });
    }
    if (!w) this.overridden = null;
  }

  status(): (WindowState & { autoDrained: boolean }) | null {
    const w = this.state();
    return w && { ...w, autoDrained: this.drainedFor === w.start };
  }
}
