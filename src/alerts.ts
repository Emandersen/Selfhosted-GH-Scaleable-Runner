import type { FetchFn } from "./github.ts";
import type { Settings } from "./types.ts";

export interface Alert {
  title: string;
  message: string;
}

export async function sendAlert(settings: Pick<Settings, "discordWebhook" | "ntfyUrl">, fetchFn: FetchFn, alert: Alert): Promise<string[]> {
  const errors: string[] = [];
  const sends: Promise<void>[] = [];
  const attempt = async (name: string, p: () => Promise<Response>) => {
    try {
      const r = await p();
      if (!r.ok) errors.push(`${name}: HTTP ${r.status}`);
    } catch (e) {
      errors.push(`${name}: ${(e as Error).message}`);
    }
  };
  if (settings.discordWebhook) {
    sends.push(
      attempt("discord", () =>
        fetchFn(settings.discordWebhook, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content: `**${alert.title}**\n${alert.message}` }),
        }),
      ),
    );
  }
  if (settings.ntfyUrl) {
    sends.push(
      attempt("ntfy", () =>
        fetchFn(settings.ntfyUrl, { method: "POST", headers: { Title: alert.title, Tags: "warning" }, body: alert.message }),
      ),
    );
  }
  await Promise.all(sends);
  return errors;
}
