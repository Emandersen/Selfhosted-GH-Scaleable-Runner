import type { FetchFn } from "./github.ts";
import type { Settings } from "./types.ts";

export type Severity = "info" | "warning" | "error";

export interface Alert {
  title: string;
  message: string;
  /** Colour/emoji on Discord and Slack (#55); default warning. */
  severity?: Severity;
  /** Short facts shown as fields, e.g. repo / job / runner. */
  fields?: { name: string; value: string }[];
  /** Buttons / links, e.g. the GitHub run. */
  links?: { label: string; url: string }[];
}

export type Channel = "discord" | "slack" | "ntfy";
export const CHANNELS: Channel[] = ["discord", "slack", "ntfy"];

const COLOR: Record<Severity, number> = { info: 0x3fb950, warning: 0xd29922, error: 0xf85149 };
const EMOJI: Record<Severity, string> = { info: "✅", warning: "⚠️", error: "🔴" };

/** Discord webhook body: one embed coloured by severity (#55). */
export function discordPayload(a: Alert): unknown {
  const sev = a.severity ?? "warning";
  return {
    embeds: [
      {
        title: `${EMOJI[sev]} ${a.title}`.slice(0, 256),
        description: [a.message, ...(a.links ?? []).map((l) => `[${l.label}](${l.url})`)].join("\n").slice(0, 4000),
        color: COLOR[sev],
        ...(a.links?.[0] ? { url: a.links[0].url } : {}),
        ...(a.fields?.length ? { fields: a.fields.slice(0, 25).map((f) => ({ name: f.name.slice(0, 256), value: f.value.slice(0, 1024) || "—", inline: true })) } : {}),
      },
    ],
  };
}

/** Slack incoming-webhook body: Block Kit with a plain-text fallback (#55). */
export function slackPayload(a: Alert): unknown {
  const sev = a.severity ?? "warning";
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return {
    text: `${EMOJI[sev]} ${a.title}: ${a.message}`.slice(0, 3000),
    blocks: [
      { type: "header", text: { type: "plain_text", text: `${EMOJI[sev]} ${a.title}`.slice(0, 150), emoji: true } },
      { type: "section", text: { type: "mrkdwn", text: esc(a.message).slice(0, 3000) } },
      ...(a.fields?.length ? [{ type: "section", fields: a.fields.slice(0, 10).map((f) => ({ type: "mrkdwn", text: `*${esc(f.name)}*\n${esc(f.value) || "—"}`.slice(0, 2000) })) }] : []),
      ...(a.links?.length ? [{ type: "actions", elements: a.links.slice(0, 5).map((l) => ({ type: "button", text: { type: "plain_text", text: l.label.slice(0, 75) }, url: l.url })) }] : []),
    ],
  };
}

/** Plain text for ntfy (and anything else that isn't Discord or Slack). */
export function plainText(a: Alert): string {
  return [a.message, ...(a.fields ?? []).map((f) => `${f.name}: ${f.value}`), ...(a.links ?? []).map((l) => `${l.label}: ${l.url}`)].join("\n");
}

/** sendAlert with the current settings, to the given channels (routing, #88); bindable for main.ts. */
export function sendRouted(store: { getSettings(): Pick<Settings, "discordWebhook" | "ntfyUrl" | "slackWebhook"> }, fetchFn: FetchFn, alert: Alert, channels?: Channel[]): Promise<string[]> {
  return sendAlert(store.getSettings(), fetchFn, alert, undefined, channels);
}

/**
 * Sends to every configured channel (or only `only`, for the Settings test button). Returns errors as
 * "channel: reason"; a channel that isn't configured is skipped (or reported when asked for explicitly).
 */
export async function sendAlert(settings: Pick<Settings, "discordWebhook" | "ntfyUrl" | "slackWebhook">, fetchFn: FetchFn, alert: Alert, only?: Channel, channels: Channel[] = CHANNELS): Promise<string[]> {
  const errors: string[] = [];
  const json = (url: string, body: unknown) => fetchFn(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const targets: Record<Channel, [string, () => Promise<Response>]> = {
    discord: [settings.discordWebhook, () => json(settings.discordWebhook, discordPayload(alert))],
    slack: [settings.slackWebhook, () => json(settings.slackWebhook, slackPayload(alert))],
    ntfy: [settings.ntfyUrl, () => fetchFn(settings.ntfyUrl, { method: "POST", headers: { Title: alert.title, Tags: alert.severity === "info" ? "white_check_mark" : "warning", Priority: alert.severity === "error" ? "high" : "default" }, body: plainText(alert) })],
  };
  await Promise.all(
    (only ? [only] : channels).map(async (name) => {
      const [url, send] = targets[name];
      if (!url) {
        if (only) errors.push(`${name}: not configured`);
        return;
      }
      try {
        const r = await send();
        if (!r.ok) errors.push(`${name}: HTTP ${r.status}`);
      } catch (e) {
        errors.push(`${name}: ${(e as Error).message}`);
      }
    }),
  );
  return errors;
}
