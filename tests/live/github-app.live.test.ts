/**
 * Live GitHub App check (#2). Skipped unless GHAAR_LIVE_GITHUB=1. Needs:
 *   GHAAR_URL     a running GHAAR with a GitHub App connected and installed (e.g. http://127.0.0.1:18080)
 *   GHAAR_TOKEN   an API token from Settings → API tokens
 *   GHAAR_REPO    owner/name of an installed repo that has .github/workflows/ghaar-smoke.yml
 * and an authenticated `gh` CLI. Creating + installing the App is done once in the browser (README → GitHub App).
 */
import { expect, test } from "bun:test";

const env = process.env;
const live = env.GHAAR_LIVE_GITHUB === "1";
const api = async <T>(path: string): Promise<T> => {
  const r = await fetch(`${env.GHAAR_URL}${path}`, { headers: { authorization: `Bearer ${env.GHAAR_TOKEN}` } });
  expect(r.status).toBe(200);
  return (await r.json()) as T;
};
const gh = (...args: string[]) => {
  const p = Bun.spawnSync(["gh", ...args, "-R", env.GHAAR_REPO!]);
  if (p.exitCode !== 0) throw new Error(`gh ${args.join(" ")}: ${p.stderr}`);
  return p.stdout.toString().trim();
};

test.skipIf(!live)("create → install → JIT runner registers → job completes", async () => {
  // create + install: the App exists and is installed with access to the repo
  const app = await api<{ configured: boolean; installations: { id: number }[]; error: string | null }>("/api/github-app");
  expect(app.configured).toBe(true);
  expect(app.error).toBeNull();
  expect(app.installations.length).toBeGreaterThan(0);
  const targets = await api<{ name: string; kind: string; enabled: boolean }[]>("/api/targets");
  expect(targets.some((t) => t.enabled && (t.name === env.GHAAR_REPO || (t.kind === "org" && env.GHAAR_REPO!.startsWith(`${t.name}/`))))).toBe(true);

  // a real queued job → GHAAR mints a JIT runner (installation token) → the job succeeds on it
  const before = gh("run", "list", "-w", "ghaar-smoke.yml", "-L1", "--json", "databaseId", "--jq", ".[0].databaseId");
  gh("workflow", "run", "ghaar-smoke.yml");
  let id = before;
  for (let i = 0; i < 30 && id === before; i++) {
    await Bun.sleep(5000);
    id = gh("run", "list", "-w", "ghaar-smoke.yml", "-L1", "--json", "databaseId", "--jq", ".[0].databaseId");
  }
  expect(id).not.toBe(before);
  let run = { status: "", conclusion: "" };
  for (let i = 0; i < 60 && run.status !== "completed"; i++) {
    await Bun.sleep(10_000);
    run = JSON.parse(gh("run", "view", id, "--json", "status,conclusion"));
  }
  expect(run.conclusion).toBe("success");
  const p = Bun.spawnSync(["gh", "api", `repos/${env.GHAAR_REPO}/actions/runs/${id}/jobs`, "--jq", ".jobs[0].runner_name"]);
  expect(p.stdout.toString().trim()).toStartWith("ghaar-");
}, 15 * 60_000);
