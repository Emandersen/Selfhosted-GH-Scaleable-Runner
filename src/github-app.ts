import { createSign } from "node:crypto";
import type { Store } from "./db.ts";
import { GitHubError, type FetchFn, type GitHub } from "./github.ts";

/** A GitHub App created through the manifest flow; stored encrypted. */
export interface AppConfig {
  id: number;
  slug: string;
  clientId: string;
  pem: string;
  htmlUrl: string;
  /** Account that owns the app (for the settings link); absent on apps saved by older versions. */
  owner?: { login: string; type: string };
  /** OAuth client secret, for Sign in with GitHub (#24). Saved on creation; older apps set it in Settings. */
  clientSecret?: string;
  /** This app's webhook secret (#75); apps from older versions use the WEBHOOK_SECRET setting. */
  webhookSecret?: string;
}

export interface Installation {
  id: number;
  account: string;
  type: "User" | "Organization";
  selection: "all" | "selected";
}

export interface HookStatus {
  /** The app has a webhook configured at all (apps created without one return 404). */
  enabled: boolean;
  url: string;
  /** App is subscribed to workflow_job events (apps made before webhooks were default may not be). */
  subscribed: boolean;
  deliveries: { id: number | string; event: string; status: number; at: number }[];
}

export interface AvailableEntry {
  kind: "org" | "repo";
  name: string;
  installationId: number;
  /** Existing target serving this name, if any. */
  targetId: number | null;
  enabled: boolean | null;
}

export interface AvailableInstallation {
  installationId: number;
  account: string;
  type: "User" | "Organization";
  entries: AvailableEntry[];
}

export interface SyncResult {
  installations: Installation[];
  added: string[];
  disabled: string[];
  reenabled: string[];
}

/** Permissions an installation needs to mint JIT runners and see queued jobs. */
export const APP_PERMISSIONS = {
  administration: "write",
  organization_self_hosted_runners: "write",
  actions: "write", // re-run a job after an infrastructure failure (#18, #70)
  contents: "read", // read .github/workflows for the risk scan (#63)
  metadata: "read",
};

/** Webhooks are always on: if GitHub can't reach this URL deliveries fail harmlessly and polling covers it. */
export function appManifest(baseUrl: string): Record<string, unknown> {
  const base = baseUrl.replace(/\/+$/, "");
  return {
    name: `ghaar-${new URL(base).hostname.replace(/[^a-z0-9-]/gi, "-")}`.slice(0, 34),
    url: base,
    redirect_url: `${base}/api/github-app/callback`,
    setup_url: `${base}/api/github-app/setup`,
    setup_on_update: true,
    public: false,
    default_permissions: APP_PERMISSIONS,
    hook_attributes: { url: `${base}/api/webhooks/github`, active: true },
    default_events: ["workflow_job"],
  };
}

const b64url = (s: string | Buffer) => Buffer.from(s).toString("base64url");

/** RS256 app JWT (10 min max per GitHub; backdated 60s for clock skew). */
export function appJwt(appId: number, pem: string, now: number): string {
  const iat = Math.floor(now / 1000) - 60;
  const head = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(JSON.stringify({ iat, exp: iat + 540, iss: String(appId) }))}`;
  const sig = createSign("RSA-SHA256").update(head).sign(pem);
  return `${head}.${b64url(sig)}`;
}

const REVOKED = "GitHub App access revoked on GitHub";
const TOKEN_MARGIN_MS = 5 * 60 * 1000;

export class GitHubApp {
  private tokens = new Map<number, { token: string; expiresAt: number }>();
  /** Installation id → owning app id, learned from listInstallations. */
  private owners = new Map<number, number>();

  constructor(
    private store: Store,
    private gh: GitHub,
    private fetchFn: FetchFn,
    private now: () => number = Date.now,
    private api = "https://api.github.com",
    private web = "https://github.com",
  ) {}

  /** The first connected app (single-app callers); see configs() for all. */
  config(): AppConfig | null {
    return this.store.getGitHubApp();
  }

  configs(): AppConfig[] {
    return this.store.getGitHubApps();
  }

  /** The app Sign in with GitHub uses: the first one with a client secret. */
  oauthConfig(): AppConfig | null {
    return this.configs().find((c) => c.clientSecret) ?? null;
  }

  byId(id: number): AppConfig | null {
    return this.configs().find((c) => c.id === id) ?? null;
  }

  /** Where the browser POSTs the manifest (personal account, or an org that will own the app). */
  manifestUrl(owner: string, state: string): string {
    const path = owner ? `/organizations/${encodeURIComponent(owner)}/settings/apps/new` : "/settings/apps/new";
    return `${this.web}${path}?state=${encodeURIComponent(state)}`;
  }

  installUrl(cfg: AppConfig): string {
    return `${cfg.htmlUrl}/installations/new`;
  }

  /** Exchanges the one-time manifest code for the app's credentials and saves them. */
  async convert(code: string): Promise<AppConfig> {
    const res = await this.fetchFn(`${this.api}/app-manifests/${encodeURIComponent(code)}/conversions`, {
      method: "POST",
      headers: { Accept: "application/vnd.github+json", "User-Agent": "ghaar" },
    });
    if (!res.ok) throw new Error(`GitHub App creation failed: HTTP ${res.status}`);
    const r = (await res.json()) as {
      id: number; slug: string; client_id: string; client_secret?: string; pem: string; html_url: string; webhook_secret: string | null; owner: { login: string; type: string };
    };
    const cfg: AppConfig = { id: r.id, slug: r.slug, clientId: r.client_id, pem: r.pem, htmlUrl: r.html_url, owner: { login: r.owner.login, type: r.owner.type }, ...(r.client_secret ? { clientSecret: r.client_secret } : {}), ...(r.webhook_secret ? { webhookSecret: r.webhook_secret } : {}) };
    this.store.setGitHubApp(cfg); // added next to any existing apps (#75)
    return cfg;
  }

  private jwt(cfg: AppConfig): string {
    return appJwt(cfg.id, cfg.pem, this.now());
  }

  async listInstallations(cfg: AppConfig): Promise<Installation[]> {
    const rows = await this.gh.request<{ id: number; account: { login: string; type: string }; repository_selection: string }[]>(
      this.jwt(cfg),
      "/app/installations?per_page=100",
    );
    for (const i of rows) this.owners.set(i.id, cfg.id);
    return rows.map((i) => ({
      id: i.id,
      account: i.account.login,
      type: i.account.type === "Organization" ? "Organization" : "User",
      selection: i.repository_selection === "selected" ? "selected" : "all",
    }));
  }

  /** Short-lived installation token, cached until 5 minutes before it expires. */
  async installationToken(installationId: number): Promise<string | null> {
    const cfg = await this.ownerOf(installationId);
    if (!cfg) return null;
    const hit = this.tokens.get(installationId);
    if (hit && hit.expiresAt - TOKEN_MARGIN_MS > this.now()) return hit.token;
    const r = await this.gh.request<{ token: string; expires_at: string }>(this.jwt(cfg), `/app/installations/${installationId}/access_tokens`, {
      method: "POST",
    });
    this.tokens.set(installationId, { token: r.token, expiresAt: Date.parse(r.expires_at) });
    return r.token;
  }

  /** The app an installation belongs to; unknown ones are looked up across all apps once. */
  private async ownerOf(installationId: number): Promise<AppConfig | null> {
    const apps = this.configs();
    if (!this.owners.has(installationId)) for (const cfg of apps) await this.listInstallations(cfg).catch(() => []);
    const id = this.owners.get(installationId);
    // A lone app keeps working even if GitHub couldn't be asked (older single-app behaviour).
    return apps.find((a) => a.id === id) ?? (apps.length === 1 ? apps[0]! : null);
  }

  /** Installations of every connected app. */
  async allInstallations(): Promise<Installation[]> {
    const apps = this.configs();
    if (!apps.length) throw new Error("no GitHub App is connected");
    return (await Promise.all(apps.map((cfg) => this.listInstallations(cfg)))).flat();
  }

  async installationRepos(token: string): Promise<string[]> {
    const repos: string[] = [];
    for (let page = 1; ; page++) {
      const r = await this.gh.request<{ repositories: { full_name: string; archived: boolean }[] }>(
        token,
        `/installation/repositories?per_page=100&page=${page}`,
      );
      repos.push(...r.repositories.filter((x) => !x.archived).map((x) => x.full_name));
      if (r.repositories.length < 100) break;
    }
    return repos;
  }

  /**
   * Mirrors installations into credentials + targets: an org installation becomes one org target,
   * a personal installation becomes one repo target per accessible repo. Existing targets are only
   * re-pointed at the app when they have no working credential of their own.
   */
  async sync(): Promise<SyncResult> {
    const installations = await this.allInstallations();
    const added: string[] = [];
    const covered = new Set<string>();
    const profileId = this.store.universalProfile().id;
    const maxConcurrency = Math.min(2, this.store.getSettings().globalMaxRunners);
    const autoAdd = this.store.getSettings().autoAddNewRepos;
    for (const inst of installations) {
      const credentialId = this.store.upsertAppCredential(`GitHub App · ${inst.account}`, inst.id);
      const names =
        inst.type === "Organization"
          ? [{ kind: "org" as const, name: inst.account }]
          : (await this.installationRepos((await this.installationToken(inst.id))!)).map((name) => ({ kind: "repo" as const, name }));
      for (const n of names) {
        covered.add(n.name);
        const existing = this.store.listTargets().find((t) => t.name === n.name);
        if (!existing && autoAdd) {
          this.store.createTarget({ ...n, profileId, credentialId, maxConcurrency, minWarm: 0, enabled: true });
          added.push(n.name);
        } else if (existing && !this.store.hasCredential(existing.credentialId)) {
          this.store.updateTarget(existing.id, { ...existing, credentialId });
        }
      }
    }
    // Targets served by the app but no longer accessible are disabled (not deleted); restored access re-enables them.
    const appCreds = new Set(this.store.listCredentials().filter((c) => c.kind === "app").map((c) => c.id));
    const disabled: string[] = [];
    const reenabled: string[] = [];
    for (const t of this.store.listTargets()) {
      if (t.credentialId === null || !appCreds.has(t.credentialId)) continue;
      if (!covered.has(t.name) && t.enabled) {
        this.store.setTargetSyncState(t.id, false, REVOKED);
        disabled.push(t.name);
      } else if (covered.has(t.name) && !t.enabled && t.disabledReason === REVOKED) {
        this.store.setTargetSyncState(t.id, true, null);
        reenabled.push(t.name);
      }
    }
    return { installations, added, disabled, reenabled };
  }

  /** Everything the installations can reach, marked with the target that already serves it (repo picker). */
  async available(): Promise<AvailableInstallation[]> {
    const installations = await this.allInstallations();
    const targets = this.store.listTargets();
    const entry = (kind: "org" | "repo", name: string, installationId: number): AvailableEntry => {
      const t = targets.find((x) => x.name === name);
      return { kind, name, installationId, targetId: t?.id ?? null, enabled: t ? t.enabled : null };
    };
    return Promise.all(
      installations.map(async (inst) => {
        const repos = await this.installationRepos((await this.installationToken(inst.id))!);
        return {
          installationId: inst.id,
          account: inst.account,
          type: inst.type,
          entries: [...(inst.type === "Organization" ? [entry("org", inst.account, inst.id)] : []), ...repos.map((r) => entry("repo", r, inst.id))],
        };
      }),
    );
  }

  /** Adds the picked repos/orgs as targets. Only names GitHub actually lists for an installation are accepted. */
  async select(picks: { kind: "org" | "repo"; name: string }[], profileId: number): Promise<string[]> {
    const offered = new Map((await this.available()).flatMap((i) => i.entries.map((e) => [`${e.kind}:${e.name}`, { e, account: i.account }] as const)));
    const maxConcurrency = Math.min(2, this.store.getSettings().globalMaxRunners);
    const added: string[] = [];
    for (const p of picks) {
      const hit = offered.get(`${p.kind}:${p.name}`);
      if (!hit) throw new Error(`${p.name} is not accessible to the GitHub App`);
      if (hit.e.targetId !== null || added.includes(p.name)) continue;
      const credentialId = this.store.upsertAppCredential(`GitHub App · ${hit.account}`, hit.e.installationId);
      this.store.createTarget({ kind: p.kind, name: p.name, profileId, credentialId, maxConcurrency, minWarm: 0, enabled: true });
      added.push(p.name);
    }
    return added;
  }  /** GitHub page where the app's events/permissions are edited. */
  settingsUrl(cfg: AppConfig): string {
    const base = cfg.owner?.type === "Organization" ? `/organizations/${cfg.owner.login}/settings/apps` : "/settings/apps";
    return `${this.web}${base}/${cfg.slug}/permissions`;
  }

  /** Webhook config, event subscription and recent deliveries, as GitHub sees them. */
  async hookStatus(cfg: AppConfig): Promise<HookStatus> {
    // Apps created without a webhook answer 404 on the hook endpoints; that is a state, not an error.
    const orNull = <T,>(p: Promise<T>) => p.catch((e) => (e instanceof GitHubError && e.status === 404 ? null : Promise.reject(e)));
    const [app, config, deliveries] = await Promise.all([
      this.gh.request<{ events: string[] }>(this.jwt(cfg), "/app"),
      orNull(this.gh.request<{ url: string }>(this.jwt(cfg), "/app/hook/config")),
      orNull(this.gh.request<{ id: number | string; event: string; action: string | null; status_code: number; delivered_at: string; redelivery: boolean }[]>(this.jwt(cfg), "/app/hook/deliveries?per_page=10")),
    ]);
    return {
      enabled: config !== null && !!config.url,
      url: config?.url ?? "",
      subscribed: app.events.includes("workflow_job"),
      deliveries: (deliveries ?? []).map((x) => ({
        id: x.id,
        event: x.action ? `${x.event}.${x.action}` : x.event,
        status: x.status_code,
        at: Date.parse(x.delivered_at),
      })),
    };
  }

  /** Points the app's webhook at this orchestrator's public URL. */
  async setHookUrl(cfg: AppConfig, baseUrl: string, secret?: string): Promise<string> {
    const url = `${baseUrl.replace(/\/+$/, "")}/api/webhooks/github`;
    const config = { url, content_type: "json", insecure_ssl: "0", ...(secret ? { secret } : {}) };
    await this.gh.request(this.jwt(cfg), "/app/hook/config", { method: "PATCH", body: JSON.stringify(config) });
    return url;
  }

  /** Re-sends the most recent delivery so the user can check that GitHub reaches us. */
  async testHook(cfg: AppConfig): Promise<void> {
    const recent = await this.gh.request<{ id: number | string }[]>(this.jwt(cfg), "/app/hook/deliveries?per_page=1");
    if (!recent.length) throw new Error("GitHub has no deliveries to resend yet — queue a job or change the app's repo access to trigger one");
    await this.gh.request(this.jwt(cfg), `/app/hook/deliveries/${recent[0]!.id}/attempts`, { method: "POST" });
  }  /** Disconnects one app, or all of them. */
  disconnect(id?: number): void {
    if (id === undefined) this.store.clearGitHubApp();
    else this.store.removeGitHubApp(id);
    this.tokens.clear();
    this.owners.clear();
  }
}

/** Resolves a credential to a usable token: a stored PAT, or a freshly minted installation token. */
export class Tokens {
  constructor(
    private store: Store,
    private app: GitHubApp,
  ) {}

  async get(credentialId: number | null): Promise<string | null> {
    const src = this.store.getCredentialSource(credentialId);
    if (!src) return null;
    if ("token" in src) return src.token;
    return this.app.installationToken(src.installationId);
  }

  isApp(credentialId: number | null): boolean {
    const src = this.store.getCredentialSource(credentialId);
    return !!src && "installationId" in src;
  }
}

export type TokenSource = Pick<Tokens, "get">;
