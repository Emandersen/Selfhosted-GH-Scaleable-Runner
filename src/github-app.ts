import { createSign } from "node:crypto";
import type { Store } from "./db.ts";
import type { FetchFn, GitHub } from "./github.ts";

/** A GitHub App created through the manifest flow; stored encrypted. */
export interface AppConfig {
  id: number;
  slug: string;
  clientId: string;
  pem: string;
  htmlUrl: string;
}

export interface Installation {
  id: number;
  account: string;
  type: "User" | "Organization";
  selection: "all" | "selected";
}

export interface SyncResult {
  installations: Installation[];
  added: string[];
}

/** Permissions an installation needs to mint JIT runners and see queued jobs. */
export const APP_PERMISSIONS = {
  administration: "write",
  organization_self_hosted_runners: "write",
  actions: "read",
  metadata: "read",
};

export function appManifest(baseUrl: string, webhooks: boolean): Record<string, unknown> {
  const base = baseUrl.replace(/\/+$/, "");
  return {
    name: `ghr-autoscale-${new URL(base).hostname.replace(/[^a-z0-9-]/gi, "-")}`.slice(0, 34),
    url: base,
    redirect_url: `${base}/api/github-app/callback`,
    setup_url: `${base}/api/github-app/setup`,
    setup_on_update: true,
    public: false,
    default_permissions: APP_PERMISSIONS,
    ...(webhooks
      ? { hook_attributes: { url: `${base}/api/webhooks/github`, active: true }, default_events: ["workflow_job"] }
      : {}),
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

const TOKEN_MARGIN_MS = 5 * 60 * 1000;

export class GitHubApp {
  private tokens = new Map<number, { token: string; expiresAt: number }>();

  constructor(
    private store: Store,
    private gh: GitHub,
    private fetchFn: FetchFn,
    private now: () => number = Date.now,
    private api = "https://api.github.com",
    private web = "https://github.com",
  ) {}

  config(): AppConfig | null {
    return this.store.getGitHubApp();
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
  async convert(code: string): Promise<AppConfig & { webhookSecret: string | null }> {
    const res = await this.fetchFn(`${this.api}/app-manifests/${encodeURIComponent(code)}/conversions`, {
      method: "POST",
      headers: { Accept: "application/vnd.github+json", "User-Agent": "selfhosted-gh-scaleable-runner" },
    });
    if (!res.ok) throw new Error(`GitHub App creation failed: HTTP ${res.status}`);
    const r = (await res.json()) as { id: number; slug: string; client_id: string; pem: string; html_url: string; webhook_secret: string | null };
    const cfg: AppConfig = { id: r.id, slug: r.slug, clientId: r.client_id, pem: r.pem, htmlUrl: r.html_url };
    this.store.setGitHubApp(cfg);
    this.tokens.clear();
    return { ...cfg, webhookSecret: r.webhook_secret };
  }

  private jwt(cfg: AppConfig): string {
    return appJwt(cfg.id, cfg.pem, this.now());
  }

  async listInstallations(cfg: AppConfig): Promise<Installation[]> {
    const rows = await this.gh.request<{ id: number; account: { login: string; type: string }; repository_selection: string }[]>(
      this.jwt(cfg),
      "/app/installations?per_page=100",
    );
    return rows.map((i) => ({
      id: i.id,
      account: i.account.login,
      type: i.account.type === "Organization" ? "Organization" : "User",
      selection: i.repository_selection === "selected" ? "selected" : "all",
    }));
  }

  /** Short-lived installation token, cached until 5 minutes before it expires. */
  async installationToken(installationId: number): Promise<string | null> {
    const cfg = this.config();
    if (!cfg) return null;
    const hit = this.tokens.get(installationId);
    if (hit && hit.expiresAt - TOKEN_MARGIN_MS > this.now()) return hit.token;
    const r = await this.gh.request<{ token: string; expires_at: string }>(this.jwt(cfg), `/app/installations/${installationId}/access_tokens`, {
      method: "POST",
    });
    this.tokens.set(installationId, { token: r.token, expiresAt: Date.parse(r.expires_at) });
    return r.token;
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
    const cfg = this.config();
    if (!cfg) throw new Error("no GitHub App is connected");
    const installations = await this.listInstallations(cfg);
    const added: string[] = [];
    const profileId = this.store.universalProfile().id;
    const maxConcurrency = Math.min(2, this.store.getSettings().globalMaxRunners);
    for (const inst of installations) {
      const credentialId = this.store.upsertAppCredential(`GitHub App · ${inst.account}`, inst.id);
      const names =
        inst.type === "Organization"
          ? [{ kind: "org" as const, name: inst.account }]
          : (await this.installationRepos((await this.installationToken(inst.id))!)).map((name) => ({ kind: "repo" as const, name }));
      for (const n of names) {
        const existing = this.store.listTargets().find((t) => t.name === n.name);
        if (!existing) {
          this.store.createTarget({ ...n, profileId, credentialId, maxConcurrency, minWarm: 0, enabled: true });
          added.push(n.name);
        } else if (!this.store.hasCredential(existing.credentialId)) {
          this.store.updateTarget(existing.id, { ...existing, credentialId });
        }
      }
    }
    return { installations, added };
  }

  disconnect(): void {
    this.store.clearGitHubApp();
    this.tokens.clear();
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
