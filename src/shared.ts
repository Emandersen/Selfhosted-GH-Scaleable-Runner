// Pure helpers shared by the server and the browser bundle.

export type LogClass = "job" | "ok" | "fail" | "error" | "plain";

export function classifyLine(line: string): LogClass {
  if (/Running job:|▶/.test(line)) return "job";
  if (/completed with result: Succeeded|✔|\bsucceeded\b/i.test(line)) return "ok";
  if (/completed with result: (Failed|Canceled)|✖|\bfailed\b/i.test(line)) return "fail";
  if (/\berror\b|\bfatal\b|exception/i.test(line)) return "error";
  return "plain";
}

export const LISTENING_MARKER = "Listening for Jobs";

/** Drops a runner's startup banner: everything before "Listening for Jobs". */
export function hideBanner<T extends { runner: string; line: string }>(lines: T[], seen = new Set<string>()): T[] {
  return lines.filter((l) => {
    if (seen.has(l.runner)) return true;
    if (l.line.includes(LISTENING_MARKER)) seen.add(l.runner);
    return l.line.startsWith("[ghaar]");
  });
}

export function formatDuration(sec: number): string {
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}m ${sec % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function formatBytes(n: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${i === 0 ? n : n.toFixed(1)} ${units[i]}`;
}

/** Minimal POSIX-ish word splitting for user-supplied docker flags. */
export function shellSplit(input: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  let has = false;
  for (let i = 0; i < input.length; i++) {
    const c = input[i]!;
    if (quote) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"' && i + 1 < input.length) cur += input[++i];
      else cur += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      has = true;
    } else if (c === "\\" && i + 1 < input.length) {
      cur += input[++i];
      has = true;
    } else if (/\s/.test(c)) {
      if (has) out.push(cur);
      cur = "";
      has = false;
    } else {
      cur += c;
      has = true;
    }
  }
  if (quote) throw new Error("unterminated quote in docker flags");
  if (has) out.push(cur);
  return out;
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

const SIZE_RE = /^(\d+(?:\.\d+)?)([bkmg]?)$/i;
const UNIT: Record<string, number> = { "": 1, b: 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 };
/** Bytes for a docker size string ("512m", "8g"), or null if malformed. */
export function parseSize(s: string): number | null {
  const m = SIZE_RE.exec(s.trim());
  return m ? Number(m[1]) * UNIT[m[2]!.toLowerCase()]! : null;
}
