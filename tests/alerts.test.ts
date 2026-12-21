import { describe, expect, test } from "bun:test";
import { discordPayload, plainText, sendAlert, slackPayload, type Alert } from "../src/alerts.ts";
import { FakeFetch, jsonRes } from "./helpers.ts";

const all = { discordWebhook: "https://discord/x", slackWebhook: "https://hooks.slack/x", ntfyUrl: "https://ntfy/t" };
const jobFailed: Alert = {
  title: "Job failed: build",
  message: "o/r · ghaar-1 · 42s (exit 1)",
  severity: "error",
  fields: [{ name: "repo", value: "o/r" }, { name: "job", value: "build" }],
  links: [{ label: "GitHub run", url: "https://github.com/o/r/runs/123" }],
};

describe("alerts (#55)", () => {
  test("slack webhook receives block kit payload", async () => {
    const f = new FakeFetch().on("POST", /slack/, () => jsonRes({}));
    expect(await sendAlert({ ...all, discordWebhook: "", ntfyUrl: "" }, f.fn, jobFailed)).toEqual([]);
    const body = JSON.parse(f.calls[0]!.init.body as string);
    expect(body.text).toBe("🔴 Job failed: build: o/r · ghaar-1 · 42s (exit 1)");
    expect(body.blocks.map((b: any) => b.type)).toEqual(["header", "section", "section", "actions"]);
    expect(body.blocks[0].text).toEqual({ type: "plain_text", text: "🔴 Job failed: build", emoji: true });
    expect(body.blocks[2].fields[0]).toEqual({ type: "mrkdwn", text: "*repo*\no/r" });
    expect(body.blocks[3].elements[0]).toEqual({ type: "button", text: { type: "plain_text", text: "GitHub run" }, url: "https://github.com/o/r/runs/123" });
    // mrkdwn control characters from job names are escaped; minimal alerts have just header + text
    const plain = slackPayload({ title: "T", message: "<!channel> & co" }) as any;
    expect(plain.blocks).toHaveLength(2);
    expect(plain.blocks[1].text.text).toBe("&lt;!channel&gt; &amp; co");
  });

  test("discord receives embed with severity colour and run link", async () => {
    const f = new FakeFetch().on("POST", /discord/, () => jsonRes({}));
    await sendAlert({ ...all, slackWebhook: "", ntfyUrl: "" }, f.fn, jobFailed);
    const e = JSON.parse(f.calls[0]!.init.body as string).embeds[0];
    expect(e).toMatchObject({ title: "🔴 Job failed: build", color: 0xf85149, url: "https://github.com/o/r/runs/123" });
    expect(e.description).toBe("o/r · ghaar-1 · 42s (exit 1)\n[GitHub run](https://github.com/o/r/runs/123)");
    expect(e.fields).toEqual([{ name: "repo", value: "o/r", inline: true }, { name: "job", value: "build", inline: true }]);
    // default severity is warning (amber); info is green; no links → no url, no fields
    expect((discordPayload({ title: "T", message: "M" }) as any).embeds[0]).toEqual({ title: "⚠️ T", description: "M", color: 0xd29922 });
    expect((discordPayload({ title: "T", message: "M", severity: "info", fields: [{ name: "x", value: "" }] }) as any).embeds[0]).toMatchObject({ color: 0x3fb950, fields: [{ name: "x", value: "—", inline: true }] });
  });

  test("ntfy stays plain; one channel only; errors per channel", async () => {
    const f = new FakeFetch().on("POST", /discord/, () => jsonRes({}, 500)).on("POST", /ntfy/, () => {
      throw new Error("down");
    }).on("POST", /slack/, () => jsonRes({}));
    expect(await sendAlert(all, f.fn, jobFailed)).toEqual(["discord: HTTP 500", "ntfy: down"]);
    const ntfy = f.calls.find((c) => c.url.includes("ntfy"))!;
    expect(ntfy.init.body).toBe(plainText(jobFailed));
    expect(plainText(jobFailed)).toBe("o/r · ghaar-1 · 42s (exit 1)\nrepo: o/r\njob: build\nGitHub run: https://github.com/o/r/runs/123");
    expect((ntfy.init.headers as Record<string, string>).Priority).toBe("high");
    // test button: just one channel; an unconfigured one is reported
    const g = new FakeFetch().on("POST", /slack/, () => jsonRes({}));
    expect(await sendAlert(all, g.fn, { title: "T", message: "M", severity: "info" }, "slack")).toEqual([]);
    expect(g.calls).toHaveLength(1);
    expect(await sendAlert({ ...all, ntfyUrl: "" }, g.fn, { title: "T", message: "M" }, "ntfy")).toEqual(["ntfy: not configured"]);
    const h = new FakeFetch().on("POST", /ntfy/, () => jsonRes({}));
    await sendAlert({ ...all, discordWebhook: "", slackWebhook: "" }, h.fn, { title: "T", message: "M", severity: "info" });
    expect((h.calls[0]!.init.headers as Record<string, string>)).toMatchObject({ Tags: "white_check_mark", Priority: "default" });
    // nothing configured: no-op
    expect(await sendAlert({ discordWebhook: "", slackWebhook: "", ntfyUrl: "" }, h.fn, jobFailed)).toEqual([]);
  });
});

describe("rate-limit alerts (#68)", () => {
  test("rate-limit warning and recovery alert once each", async () => {
    const { Watcher } = await import("../src/watcher.ts");
    const { GitHub, rateKey } = await import("../src/github.ts");
    const { LogBus } = await import("../src/logs.ts");
    const { patTokens, testStore } = await import("./helpers.ts");
    let now = 1_000_000;
    const store = testStore();
    const cred = store.createCredential("ci-bot", "tok");
    store.createTarget({ kind: "repo", name: "o/r", profileId: 1, credentialId: cred.id, maxConcurrency: 1, minWarm: 0, enabled: true });
    const gh = new GitHub(async () => new Response("{}"));
    gh.listQueuedJobs = async () => [];
    const alerts: { title: string; severity?: string; message: string }[] = [];
    const w = new Watcher({ store, gh, orch: { draining: false, stopping: false } as never, logs: new LogBus(), alert: async (a) => void alerts.push(a), tokens: patTokens(store), now: () => now });
    const key = rateKey("tok");
    const set = (remaining: number) => gh.rates.set(key, { remaining, limit: 5000, resetAt: now + 3600_000, seenAt: now });
    await w.tick();
    set(400); // 8% < 10%
    await w.tick();
    set(300);
    await w.tick();
    set(900); // 18%: not yet recovered (needs 2× the threshold)
    await w.tick();
    set(4999);
    await w.tick();
    await w.tick();
    expect(alerts.map((a) => [a.title, a.severity])).toEqual([
      ["GitHub API quota running low", "warning"],
      ["GitHub API quota recovered", "info"],
    ]);
    expect(alerts[0]!.message).toContain("ci-bot: 400 of 5000 requests left");
    // secondary limit: one warning, one "lifted"
    gh.blocked.set(key, now + 30_000);
    await w.tick();
    await w.tick();
    now += 31_000;
    await w.tick();
    await w.tick();
    expect(alerts.slice(2).map((a) => a.title)).toEqual(["GitHub secondary rate limit", "GitHub rate limit lifted"]);
  });
});
