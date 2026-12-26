# GHAAR — GitHub Automatic Actions Runner

A self-hosted, **auto-scaling GitHub Actions runner orchestrator** with a web UI. It runs as one Docker container next to your Docker daemon and:

- keeps a **warm standby pool** of pre-booted runner containers (default: 1), so a queued job starts in about 1–2 seconds
- watches your repositories and organizations for queued jobs labeled **`self-hosted-autoscale`**
- hands each job to an **ephemeral, JIT-configured** runner that is thrown away afterwards
- **caches** OS packages (`docker commit`) and package-manager/tool caches (shared host dirs) across runs
- isolates each runner's `/tmp` and reaps any sibling containers a job leaves behind
- records **job history** and sends **Discord / ntfy alerts** on failures, timeouts and expired tokens

Built with Bun + TypeScript (`bun:sqlite`, `Bun.serve()`, SSE live logs). The test suite enforces 100% line and function coverage.

---

## How it works

```
             GitHub API (poll every POLL_INTERVAL s, or webhook)
                         │ queued job labeled self-hosted-autoscale
                         ▼
┌──────────────── orchestrator container ────────────────┐
│ watcher ──► orchestrator ──► POST .../generate-jitconfig│
│                  │                                      │
│                  │ write encoded JIT config (0600)      │
│                  ▼                                      │
│   $HOST_TMP_DIR/ghaar-<id>/tmp/.jit                       │
└──────────────────┼──────────────────────────────────────┘
                   │ (bind mount = the runner's /tmp)
                   ▼
┌──── ghaar-<id> (warm standby, already booted) ────┐
│ runner-entrypoint.sh: wait for /tmp/.jit        │
│   JIT=$(cat /tmp/.jit); rm /tmp/.jit            │
│   exec ./run.sh --jitconfig "$JIT"   → 1 job    │
└──────────────────────────────────────────────────┘
        meanwhile: a replacement standby boots in the background
```

1. A standby container (`ghaar-<id>`) boots ahead of time from the profile's image (or its cached image), with a fresh copy of the actions runner, an isolated `/tmp` and the hooks mounted. Then it waits.
2. When a matching job is queued, the orchestrator mints a JIT config and writes it into that container's `/tmp/.jit`. The container reads the file, deletes it, and runs exactly one job.
3. The JIT config is **never** passed as an environment variable, so `docker commit` can't bake the secret into a cached image.
4. When the standby pool is empty (a burst), or for profiles with no standby, a fresh container is started with the `.jit` already in place.
5. When the job ends or times out, the orchestrator removes the sibling containers, optionally commits the cache image, removes the runner, wipes its directories, records history and sends alerts.

### Isolation (Docker-outside-of-Docker)

Each runner can use the host's Docker daemon. Two hooks keep it contained:

- **`hooks/docker-tmp-wrapper.sh`** is mounted over `/usr/local/bin/docker` inside the runner. It rewrites bind-mount sources such as `-v /tmp:…`, `--volume`, and `--mount source=/tmp…` to the runner's real host paths. That way, sibling containers see the runner's isolated `/tmp` without any workflow changes. It also adds `--label ghaar.parent=ghaar-<id>` to every `docker run` and `docker create`, so leftover siblings get reaped.
- **`hooks/cleanup-tmp.sh`** runs as `ACTIONS_RUNNER_HOOK_JOB_COMPLETED` and wipes `/tmp`. It skips the busy nested mountpoint, retries with `sudo -n` when needed, and always exits 0.

### Compatibility

Checked against real GitHub with [`ghaar-compat.yml`](.github/workflows/ghaar-compat.yml); run it yourself from the Actions tab.

| Feature | Status | Notes |
|---|---|---|
| Plain steps, `actions/checkout` | ✅ | |
| `container:` jobs (incl. Alpine images) | ✅ | runner workspace, externals and tool cache are path-mapped for the sibling container |
| `services:` with health checks | ✅ | runners use host networking, so `localhost:<port>` works as on GitHub-hosted runners |
| `docker run -v /tmp:…` / `-v $PWD:…` in steps | ✅ | `/tmp` is the runner's isolated tmp, shared with siblings |
| Docker container actions (`uses: docker://…`) | ✅ | |

Caveats: two jobs that publish the **same host port** at the same time conflict, as on any single-host self-hosted runner. Isolated profiles have no Docker access at all, so container jobs and services don't work there.### Caching

| Layer | What | Where |
|---|---|---|
| 1. OS image | After a clean exit (code 0), the container is committed once per profile (with a per-profile mutex) to `ghaar-cache/<profile>:latest`. New runners boot from it until it is older than `CACHE_TTL_DAYS`; after that they start fresh from the base image, so layers never stack. | Docker images |
| 2. Shared host caches | `/opt/hostedtoolcache` (`RUNNER_TOOL_CACHE`), `/cache/pkg/{composer,npm,pip,go}` | `$HOST_DATA_DIR/.cache/` |

You can view or clear both layers from the **Cache** tab.

---

## Quick start

Requirements: Docker Engine with Compose v2.24 or newer, on Linux.

```bash
git clone https://github.com/Emandersen/Selfhosted-GH-Scaleable-Runner.git
cd Selfhosted-GH-Scaleable-Runner
docker compose up -d --build
```

No configuration is needed: state goes to `./data`, and GHAAR works out the host paths from its own mounts. To change defaults, copy `.env.example` to `.env`.

Open `http://<host>:8080` and set the admin password. A setup wizard then walks you through connecting GitHub, choosing repositories and running a first job. **Settings → doctor** checks the install: Docker access, disk, clock, GitHub reachability and host paths.

### Option A: Connect GitHub (recommended, no PATs)

1. Go to **repos & orgs → github app** and click **connect github**. GitHub opens with a prefilled, private app for this orchestrator. Click *Create GitHub App*.
2. GitHub sends you to the app's **install** screen. Choose your account or an organization, then *All repositories* or *Only select repositories*.
3. You land back in the UI. Organizations become org targets, and personal repos become repo targets, all on the universal profile.

The orchestrator mints short-lived installation tokens on demand, so nothing expires or needs rotating. To grant access to more repos or orgs later, click **install / change repo access**, then **sync targets**. This works from `localhost` or a LAN address, because GitHub only redirects your browser. Tick *deliver workflow_job webhooks* only if the URL is reachable from GitHub (for example through a Cloudflare Tunnel); the webhook secret is set up automatically.

App permissions: repository *Administration: write* (repo runners), organization *Self-hosted runners: write*, *Contents: read* (workflow risk scan), *Actions: write* (re-run a job after an infrastructure failure), *Metadata: read*. Apps created before this change have *Actions: read*: GHAAR alerts on the first refused re-run; grant *Actions: Read and write* in the App settings and accept the update on the installation.

What GitHub shows you (checked against github.com, 2026-12):

| Step | GitHub screen | What to do |
|---|---|---|
| 1 | *Create GitHub App for &lt;you&gt;* (name and URLs prefilled) | Optionally rename it, then click **Create GitHub App**. GitHub may ask for your passkey or password (sudo mode). |
| 2 | *Install &lt;app&gt;*, then pick an account | Pick your user or an organization. Only an org owner can install on an org. |
| 3 | Repository access | **All repositories** or **Only select repositories**. With *select*, GHAAR polls exactly those repos (`/installation/repositories`), never the org's other public repos. |
| 4 | Redirect back to GHAAR (`/api/github-app/setup`) | Targets are synced. Changing repo access later (`setup_action=update`) re-syncs the same way. |

### Option B: Personal access token

Under **add manually**, enter `owner/repo` or an org name, paste a PAT, and click **test token**.

| Target | Classic PAT | Fine-grained PAT |
|---|---|---|
| Repository | `repo` | Repository → **Administration: read & write**, Actions: read |
| Organization | `repo` + `admin:org` | Organization → **Self-hosted runners: read & write**, plus repository Actions: read |

PATs and the app's private key are encrypted at rest (AES-256-GCM) and never returned by the API.

### Use it in workflows

```yaml
jobs:
  build:
    runs-on: [self-hosted-autoscale]          # universal profile
  gpu:
    runs-on: [self-hosted-autoscale, gpu]     # a specialized profile with the extra label "gpu"
```

> **Note:** the server binds to `0.0.0.0:8080`. Don't expose it to the public internet without a tunnel or reverse proxy that uses TLS (Tailscale, Cloudflare Tunnel, …). The session cookie is marked `Secure` automatically behind HTTPS (`X-Forwarded-Proto: https`).

---

## Configuration

Set these in `.env`. Starred values are only defaults: you can change them later in the web UI.

| Variable | Default | Description |
|---|---|---|
| `HOST_DATA_DIR` | `./data` (detected) | Host path mounted at `/data`: SQLite, caches, runner copies, hooks |
| `HOST_TMP_DIR` | `/tmp/ghaar` | Host dir for per-runner isolated `/tmp` (mounted at the same path in the orchestrator) |
| `HOST_PORT` | `8080` | Host port for the web UI |
| `ADMIN_PASSWORD` | — | Skips the first-boot setup screen |
| `SECRET_KEY` | auto | PAT encryption key; generated into `/data/.secret` if unset |
| `DEFAULT_IMAGE` | `catthehacker/ubuntu:full-latest` | Image used by profiles that leave the image blank |
| `GLOBAL_MAX_RUNNERS`* | `4` | Hard cap on active + standby containers |
| `MIN_STANDBY_RUNNERS`* | `1` | Warm idle containers for the universal profile |
| `POLL_INTERVAL`* | `3` | Seconds between polls (backs off automatically when the rate limit runs low) |
| `CACHE_TTL_DAYS`* | `7` | Max age of `ghaar-cache/*` images; `0` disables layer-1 caching |
| `MAX_JOB_MINUTES`* | `60` | Watchdog timeout (can be overridden per profile) |
| `DISCORD_WEBHOOK`* / `NTFY_URL`* | — | Alert destinations |
| `WEBHOOK_SECRET`* | — | Enables `POST /api/webhooks/github` |

Per-target options (in the UI): profile, concurrency cap (limited by `GLOBAL_MAX_RUNNERS`), `MIN_WARM_RUNNERS`, label aliases, fork-PR policy, priority branches, a daily runner-minutes quota (finished jobs, per UTC day; over quota, jobs stay queued and one alert is sent), and enable/disable.

**Priority lanes.** When runners are scarce, queued jobs across all targets are dispatched by priority, then age: non-PR jobs on a target's priority branches (default `main, master, release/*`; `*` matches anything) go first, everything else oldest first. Active jobs are never preempted.
Per-profile options: image, extra labels, `RUNNER_ENTRYPOINT`, extra `docker run` flags, `MIN_STANDBY_RUNNERS`, `MAX_JOB_MINUTES`, and `AUTO_COMMIT_CACHE`.

### Webhooks (optional: instant pickup, less polling)

By default GHAAR **polls** GitHub. Polls use ETag conditional requests, so a quiet repo costs almost nothing: GitHub answers `304 Not Modified`, which doesn't count against the rate limit. The top bar shows billed requests per hour and the share of free polls.

With a webhook, **GitHub calls GHAAR** the moment a job is queued. This works for private repos too; every delivery is signed and verified. The only requirement is that GitHub can reach GHAAR's URL, for example through a tunnel:

```bash
cloudflared tunnel --url http://localhost:8080    # prints https://<random>.trycloudflare.com
# or
tailscale funnel 8080
```

**With the GitHub App** (no manual setup needed):

1. Go to **repos & orgs → webhooks**, paste the public URL, and click **save to github**. GHAAR updates the app's webhook URL through the API.
2. Click **resend last delivery** and check that the status shows `receiving`.

Apps created by GHAAR subscribe to `workflow_job` automatically. If the panel warns that the app isn't subscribed (apps made by older versions), follow its link and tick **Workflow job**. Installation changes (repos added or removed on GitHub) arrive as webhooks too and sync targets immediately.

While deliveries keep arriving, polling relaxes to a 30-second safety net. If no delivery arrives for an hour, polling returns to `POLL_INTERVAL` automatically.

**With PATs:** add a repo or org webhook by hand. Use payload URL `https://<public-host>/api/webhooks/github`, content type `application/json`, the secret from **Settings**, and the **Workflow jobs** event.

---

## Operations

- **Upgrade or restart in place** (`docker compose up -d --build`, or a crash): runners that are still running are adopted when the orchestrator comes back, so their jobs finish and are recorded normally; only exited or orphaned containers are reaped. Containers whose profile was deleted are removed.
- **Graceful Drain** (UI), or `docker compose stop`: stops dispatching new jobs, removes idle standbys, waits for active jobs, then exits. `stop_grace_period` is 65 minutes so jobs can finish. A second `SIGTERM`/`SIGINT` force-kills everything.
- **Force Kill All** (UI): removes every runner and sibling container right away.
- **Image pre-pull**: set `PREPULL_AT` (UTC `HH:MM`, in Settings) to `docker pull` every profile's image once a day, so the first job of the morning doesn't wait on a pull; or press **pull images** on the dashboard.
- **Maintenance windows** (Settings → `MAINTENANCE_WINDOWS`, UTC): e.g. `Sun 03:00-05:00; Mon-Fri 23:30-00:15`. GHAAR drains `MAINTENANCE_LEAD_MINUTES` (default 30) before each window, shows a banner, and resumes when it ends. A manual drain is never auto-resumed, and a manual resume mid-window is respected.
- **Emergency stop from the host**, even if the orchestrator is down:

  ```bash
  HOST_TMP_DIR=/tmp/ghaar ./kill-all.sh
  ```

  It removes all `ghaar-*`, `ghaar.managed=1` and `ghaar.parent=*` containers and wipes `$HOST_TMP_DIR/ghaar-*`.
- On boot, the orchestrator cleans up orphaned containers and directories from a previous run, then starts the standby pool.
- Logs: `docker compose logs -f`, or the live log view on the dashboard.
- **Remote nodes** (Nodes tab): add a node to get a one-command `docker run … ghaar agent --join … --token …`; the agent dials out (no inbound ports), downloads its own runner, and takes jobs on demand (no standby). Node labels plus its arch (x64/arm64) are added to its runners, so `runs-on: [self-hosted-autoscale, gpu]` lands only there. A node that is gone for 30s has its running jobs marked as infrastructure failures and re-run. Extra docker flags must be allowed on the node (`GHAAR_AGENT_ALLOWED_FLAGS`). Put the controller behind HTTPS so agents use `wss://`.
- **GitHub API quota** (#68): GHAAR reads the rate-limit headers of every GitHub response per credential (App installation or PAT; tokens are only kept as a hash) and shows remaining / limit, reset time and when it would run out at the current pace (repos & orgs → saved credentials; `ghaar_github_credential_rate_remaining` on `/metrics`). Below 20% left it polls that credential's targets less often (webhook-backed ones the least); below 5% only targets without webhooks are polled. A secondary rate limit (403/429 with `retry-after`) pauses that credential until GitHub says so. One alert when quota drops below `RATE_ALERT_PCT` (10) or a secondary limit hits, one when it recovers.
- **Workflow risk scan** (#63): when a target is added, then daily (and on **scan** in repos & orgs), GHAAR reads each repo's `.github/workflows/*.yml` and flags: `pull_request_target`/`workflow_run` checking out the PR's code, self-hosted runners in a **public** repo, untrusted `${{ github.event.* }}` / `github.head_ref` expanded inside `run:` (script injection), missing or `write-all` `permissions`, and third-party actions not pinned to a commit SHA. Each finding has file:line and a fix; the target row shows counts by severity. A failing scan never blocks adding a target. `SCAN_ALERT_NEW=true` alerts on new findings.
- **Cleanup check** (#62): after every job on the controller GHAAR verifies nothing is left: sibling containers, networks and volumes the job created (the docker wrapper labels them `ghaar.parent`), and the runner and tmp directories. Anything found is removed, recorded on the job (a *cleanup* tag in History), counted in `ghaar_cleanup_leftovers_total` and alerted. A cache commit is refused if the container holds credential-looking files (`.jit`, `.credentials`, Docker/npm/git/SSH/AWS/kube credentials).
- **Egress audit** (#61, per profile): tick *egress audit* on a profile and GHAAR records every domain its jobs look up — per repo and job, with counts, first/last seen and a **new** flag — on the History tab, plus a generated allowlist (wildcards for sites with 3+ subdomains) to start an enforcing policy from. Nothing is ever blocked: each audited runner gets its own resolver address (`127.53.x.y`, a mounted `resolv.conf`) served by the `ghaar_egress_dns` helper container (host network, started on first use), which forwards every query unchanged. Sibling containers are audited too when they can reach the helper on the Docker bridge gateway (GHAAR checks; a host firewall dropping bridge → host DNS leaves them on their normal DNS, with a warning). `EGRESS_ALERT_NEW=true` alerts on a repo's first lookup of a domain.
- **Disk-pressure guard** (#60): every minute GHAAR checks free space on its data and tmp dirs. Below `DISK_LOW_PCT` (15) it prunes until free space is back above `DISK_HIGH_PCT` (25): GHAAR's own dangling images, stopped `ghaar-` runner containers, then the oldest committed cache images that no live runner uses (Docker's host-wide build cache only with `DISK_PRUNE_BUILD_CACHE=true`). Other software's containers and images are never touched. Below `DISK_CRITICAL_PCT` (5) the controller starts no new runners and alerts, then resumes by itself. Each prune is logged and in the audit log; the dashboard shows free space.
- **Alerts** (#55): Discord (embeds), Slack (`SLACK_WEBHOOK`, Block Kit) and ntfy (plain). Job alerts are coloured by severity and link to the job on GitHub. `QUEUE_WAIT_SLO`, e.g. `p95 < 60s over 15m`, sends one alert when jobs wait too long, naming the likely fix (the profile whose warm pool kept running empty, or full capacity), and one when it recovers. Settings has a *test* button per channel.
- **Label-sized runners** (#53, off by default): with `SIZED_LABELS` on, `runs-on: [self-hosted-autoscale, cpu-4, mem-8g]` starts that job's runner with `--cpus 4 --memory 8g` (other limits from the profile). A profile's *max cpu-N* / *max mem-Ng* cap requests (default: the machine's size); over-cap jobs wait with the reason on the dashboard. Sized jobs boot their own runner (standbys keep the profile's limits) and only go to nodes big enough. `disk-` labels are not supported (Docker can't enforce disk size on most storage drivers).
- **Users and roles** (#24): the password login is the break-glass *admin*. Team members can **sign in with GitHub** through the connected App: paste the App's client secret under repos & orgs → github app (new Apps save it automatically), then set `GITHUB_ROLE_MAP`, e.g. `alice=admin, acme/sre=operator, acme=viewer` (login, org or org/team; highest match wins; anyone unmatched is refused). *viewer* reads dashboards and history; *operator* also drains/resumes, kills, spawns, pre-pulls and releases debug containers; *admin* configures everything, manages API tokens and opens debug terminals. Org/team rules need the App's *Members: read* organization permission; login rules work without it. Every sign-in, refusal and change is in the audit log under `github:<login>`.
- **LAN `actions/cache`** (#21, off by default): set `LOCAL_CACHE_URL` (Settings) to the address runners on the controller reach GHAAR at, using an IP, e.g. `http://127.0.0.1:8080` (the published port). `actions/cache` save/restore then runs against GHAAR's own cache server (GitHub's cache service v2 protocol) at LAN speed, stored under `/data/actions-cache` with a `LOCAL_CACHE_MAX_GB` LRU cap; the Cache tab shows entries, size and hit rate. Each runner gets a secret host name (`<token>.ghaar-cache`, mapped in its own `/etc/hosts`) that scopes entries to its repo (org targets share one scope), and its runner worker is patched so `ACTIONS_RESULTS_URL` reaches actions. Applies to non-isolated runners on the controller; isolated profiles, remote nodes and steps inside `container:` jobs keep using GitHub's cache. A miss or an error only warns, like on GitHub.
- **Debug mode** (#20, off by default): set a profile's *keep failed for (min)*. When a job on it fails on the controller, its container is kept (committed and restarted asleep with the same workspace mounts) and listed on the dashboard under *debug*: **terminal** opens a shell in it, **release** removes it early; it is removed automatically after the set minutes (max 240) or on shutdown. The terminal is admin-only (browser session, not API tokens), same-origin only, and every command line is written to the audit log. A shell in a non-isolated runner can use the docker socket, so treat this as root access to the host.
- **Warm standby on nodes** (#17): a node runs no runner containers until a job is placed there (the Nodes tab shows each node's median *cold start*, spawn → job running). To keep runners warm on a node, edit it and set *warm standby*, e.g. `universal=1` (profiles whose required node labels the node lacks are skipped). Lowering it removes idle extras; a node that leaves takes its standbys with it and gets them back when it rejoins.
- **GPUs and agent transport** (#72): agents (and the controller) report their GPUs (`nvidia-smi`, `rocm-smi`, or the kernel's DRM devices when neither is installed); a node with an NVIDIA/AMD GPU automatically advertises `gpu` and `gpu-nvidia`/`gpu-amd` (opt out per node). An agent refuses a plain `http://`/`ws://` controller URL on a public address unless given `--insecure`, and with `--tls-fingerprint sha256:…` (put in join commands by setting `AGENT_TLS_FINGERPRINT` on the controller) it checks the controller's certificate fingerprint before every connect and refuses on a mismatch without sending its secret.
- **Placement** (#16): a new runner goes to an online node whose labels satisfy the job and the profile's *required node labels* (e.g. `gpu`), preferring the target's *prefer nodes*, never its *avoid nodes* (`local` is the controller), then the node with the largest share of free slots; equal nodes take turns. A job that fits nowhere shows why on the dashboard ("no node has gpu", "all 2 matching nodes are full").
- **CLI**: create an API token in Settings → API tokens, then `docker compose exec -e GHAAR_TOKEN=ghaar_… orchestrator ghaar status` (also `jobs`, `logs [-f] [runner]`, `drain`, `resume`, `kill-all`, `prepull`, `doctor`). From another machine: `bun run build:cli` builds a single `dist/ghaar` binary; set `GHAAR_URL` and `GHAAR_TOKEN`. API tokens also work for scripts as `Authorization: Bearer ghaar_…`, and are audited as `token:<name>`.
- **Flaky jobs and slower steps** (Jobs tab, from `workflow_job` webhooks; polling alone can't see outcomes): jobs that both failed and passed on the same commit in the last 90 days, and steps whose median over the last week is ≥30% and ≥10s slower than over the four weeks before.
- **Config as code** (Settings): export profiles, targets and editable settings as YAML (`/api/config/export`), keep it in git, and import it on another install (`curl -b … -H "content-type: application/yaml" --data-binary @ghaar-config.yaml "…/api/config/import?dryRun=1"` for a diff, without `dryRun` to apply). Credentials are referenced by name and secrets are never exported; an import is all-or-nothing and never deletes.
- **Usage report** (Jobs tab): runner-minutes per target over the last 30 days and what GitHub-hosted runners would have cost at `HOSTED_PRICE_PER_MINUTE` (default $0.008, Linux 2-core; jobs billed per started minute). CSV: `/api/usage.csv?days=30`.
- **Status badge**: `/badge.svg` shows e.g. `GHAAR | 2/4 busy` (orange when full, grey while draining). Off by default; turn on `PUBLIC_BADGE` in Settings, or use `/badge.svg?token=$METRICS_TOKEN`: `![runners](https://ci.example.com/badge.svg)`.

## Elastic VM nodes (Proxmox)

When no node has room for a queued job, GHAAR can clone a Proxmox template VM sized for it (estimate from the job's history, else 2 CPU / 4 GB), start it, and run the node join command inside it through the QEMU guest agent; the VM joins as node `vm-<id>` (one job at a time) and is destroyed after `PROXMOX_IDLE_MINUTES` without runners.

1. Template VM: Docker, `qemu-guest-agent` enabled, converted to a template (linked clones, so creation is fast and thin).
2. API token with VM.Clone, VM.Config.*, VM.PowerMgmt, VM.Monitor, VM.Allocate, Datastore.AllocateSpace.
3. Settings → Proxmox: URL, token id/secret, node, template id, max VMs (> 0 turns it on), and the URL VMs reach this controller at.

Queued jobs show "provisioning a VM …" as their waiting reason meanwhile.

## MCP (AI assistants)

GHAAR speaks the Model Context Protocol so an assistant can answer "why is this job waiting?" or "what took the time in that run?" and, with the right role, drain/resume, spawn standbys, re-warm caches or mute alerts.

- **Remote / HTTP:** `POST /api/mcp` (JSON-RPC 2.0), authenticated with an API token (`Authorization: Bearer …`) or a session.
- **Local / stdio:** `GHAAR_URL=http://host:8080 GHAAR_TOKEN=… ghaar mcp` — e.g. in an MCP client config: `{"command": "ghaar", "args": ["mcp"], "env": {"GHAAR_URL": "…", "GHAAR_TOKEN": "…"}}`.

Every tool call is an ordinary API request with the caller's credentials: viewers get the read tools' data and a readable refusal for actions; audit entries are recorded as `mcp:<actor>`.

## Known limitations

- The GitHub App sync adds targets but never removes them. If you revoke repo access on GitHub, delete the target in the UI.
- Runner containers run as root (`RUNNER_ALLOW_RUNASROOT=1`, as the `catthehacker` images expect).
- An ephemeral runner exits 0 even when its job fails, so the layer-1 cache can be committed from a failed job's environment.
- Org targets list their repositories every 5 minutes and poll each repository's queued runs. For large orgs, use the webhook.
- GitHub assigns a queued job to *any* matching idle runner, not necessarily the one minted for it. This is normal GitHub behaviour.

---

## Development

```bash
bun install
bun test              # fails below 100% line/function coverage (see bunfig.toml)
bun x tsc --noEmit
bun run start         # needs DATA_DIR / HOST_DATA_DIR / HOST_TMP_DIR pointing at writable dirs
```

Layout: `src/` (server, orchestrator, watcher, GitHub client, store, …), `ui/` (vanilla TS SPA bundled by `Bun.build` at boot), `hooks/` (bash scripts mounted into runners), `tests/`. The bash scripts are covered by behavioural tests in `tests/hooks.test.ts`, which use stub `docker` and `sudo` binaries.

Live GitHub check (opt-in, not part of `bun test` coverage): with a running GHAAR that has the App installed,
`GHAAR_LIVE_GITHUB=1 GHAAR_URL=http://127.0.0.1:8080 GHAAR_TOKEN=ghaar_… GHAAR_REPO=owner/repo bun test tests/live` dispatches
`ghaar-smoke.yml` and asserts it succeeds on a `ghaar-` runner.

See [CLAUDE.md](CLAUDE.md) for coverage gotchas when adding code.
