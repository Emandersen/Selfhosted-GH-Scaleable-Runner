/**
 * Live compatibility check against real GitHub (#21). Skipped unless GHAAR_LIVE_GITHUB=1. Needs GHAAR_URL, GHAAR_TOKEN
 * (API token), GHAAR_REPO (with .github/workflows/ghaar-compat.yml) and an authenticated `gh`. The running GHAAR must
 * have LOCAL_CACHE_URL set and its jobs must land on the controller (e.g. no remote nodes, or avoid them).
 */
import { expect, test } from "bun:test";

const env = process.env;
const live = env.GHAAR_LIVE_GITHUB === "1";
const api = async (path: string) => (await fetch(`${env.GHAAR_URL}${path}`, { headers: { authorization: `Bearer ${env.GHAAR_TOKEN}` } })).json() as Promise<any>;
const gh = (...args: string[]) => {
  const p = Bun.spawnSync(["gh", ...args, "-R", env.GHAAR_REPO!]);
  if (p.exitCode !== 0) throw new Error(`gh ${args.join(" ")}: ${p.stderr}`);
  return p.stdout.toString().trim();
};

test.skipIf(!live)("actions/cache restores from LAN server", async () => {
  const before = (await api("/api/cache")).actionsCache;
  expect(before?.enabled).toBe(true);
  const last = gh("run", "list", "-w", "ghaar-compat.yml", "-L1", "--json", "databaseId", "--jq", ".[0].databaseId");
  gh("workflow", "run", "ghaar-compat.yml", ...(env.GHAAR_REF ? ["--ref", env.GHAAR_REF] : []));
  let id = last;
  for (let i = 0; i < 30 && id === last; i++) {
    await Bun.sleep(5000);
    id = gh("run", "list", "-w", "ghaar-compat.yml", "-L1", "--json", "databaseId", "--jq", ".[0].databaseId");
  }
  let jobs: { name: string; conclusion: string }[] = [];
  for (let i = 0; i < 90; i++) {
    await Bun.sleep(10_000);
    const run = JSON.parse(gh("run", "view", id, "--json", "status,jobs"));
    jobs = run.jobs;
    if (run.status === "completed") break;
  }
  // the restore job fails on a miss (fail-on-cache-miss) and checks the content
  expect(jobs.find((j) => j.name === "cache-save")?.conclusion).toBe("success");
  expect(jobs.find((j) => j.name === "cache-restore")?.conclusion).toBe("success");
  // container: jobs still reach GitHub's cache (the docker wrapper restores their ACTIONS_RESULTS_URL)
  expect(jobs.find((j) => j.name === "cache-container-restore")?.conclusion).toBe("success");
  expect(jobs.every((j) => j.conclusion === "success")).toBe(true);
  // ...and it was GHAAR that stored and served it, not GitHub's cache
  const after = (await api("/api/cache")).actionsCache;
  expect(after.hits).toBeGreaterThan(before.hits);
  expect(after.entries).toBeGreaterThan(before.entries);
}, 20 * 60_000);
