/**
 * Users and roles (#24). Sessions carry a login and a role:
 *   admin    everything (the local password login is always admin: the break-glass account)
 *   operator read + day-to-day actions: drain/resume, kill-all, spawn, pre-pull, release debug containers
 *   viewer   read only (minus secrets-adjacent views: tokens, audit, credentials, config export)
 * Team members sign in with GitHub through the connected App's OAuth; GITHUB_ROLE_MAP decides their role.
 */
import { timingSafeEqual } from "node:crypto";
import type { FetchFn } from "./github.ts";

export type Role = "viewer" | "operator" | "admin";
const RANK: Record<Role, number> = { viewer: 1, operator: 2, admin: 3 };
export const ROLES = Object.keys(RANK) as Role[];

export function atLeast(have: Role, need: Role): boolean {
  return RANK[have] >= RANK[need];
}

/** POSTs an operator may make. */
const OPERATOR_POSTS = [/^\/api\/actions\/(drain|resume|kill-all|spawn|prepull)$/, /^\/api\/debug\/[a-f0-9]+\/release$/, /^\/api\/alerts\/mute$/];
/** GETs that are admin-only even though they don't change anything. */
const ADMIN_GETS = [/^\/api\/tokens$/, /^\/api\/audit$/, /^\/api\/credentials$/, /^\/api\/config\/export$/, /^\/api\/settings\/schema$/];

/** The least role allowed to make this API call. */
export function requiredRole(method: string, path: string): Role {
  if (path === "/api/auth/logout") return "viewer";
  // MCP (#85): any signed-in role; each tool is a request through the normal role checks
  if (path === "/api/mcp") return "viewer";
  if (method === "GET" || method === "HEAD") return ADMIN_GETS.some((r) => r.test(path)) ? "admin" : "viewer";
  if (method === "POST" && OPERATOR_POSTS.some((r) => r.test(path))) return "operator";
  return "admin";
}

export interface RoleRule {
  /** `login`, `org` (any member) or `org/team-slug`. */
  who: string;
  role: Role;
}

/**
 * GITHUB_ROLE_MAP: comma/semicolon-separated `who=role`, e.g. "alice=admin, acme/sre=operator, acme=viewer".
 * `who` is a GitHub login, an org (members) or org/team. Throws on anything else.
 */
export function parseRoleMap(v: string): RoleRule[] {
  const out: RoleRule[] = [];
  for (const raw of v.split(/[,;\n]/)) {
    const item = raw.trim();
    if (!item) continue;
    const m = /^@?([A-Za-z0-9][A-Za-z0-9-]{0,38})(?:\/([A-Za-z0-9][A-Za-z0-9_.-]{0,99}))?\s*=\s*(viewer|operator|admin)$/i.exec(item);
    if (!m) throw new Error(`githubRoleMap: "${item.slice(0, 60)}" must look like login=role, org=role or org/team=role (role: viewer, operator, admin)`);
    out.push({ who: (m[2] ? `${m[1]}/${m[2]}` : m[1]!).toLowerCase(), role: m[3]!.toLowerCase() as Role });
  }
  return out;
}

/**
 * The highest role any rule grants. A bare name matches the user's login or one of their orgs; org/team matches a
 * team. Null when nothing matches: the user is refused.
 */
export function roleFor(login: string, orgs: string[], teams: string[], rules: RoleRule[]): Role | null {
  const ids = new Set([login, ...orgs, ...teams].map((x) => x.toLowerCase()));
  let best: Role | null = null;
  for (const r of rules) if (ids.has(r.who) && (!best || RANK[r.role] > RANK[best])) best = r.role;
  return best;
}

export function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export interface GitHubIdentity {
  login: string;
  orgs: string[];
  /** `org/team-slug` */
  teams: string[];
}

/** OAuth web flow against the connected GitHub App (user-to-server token; used once, never stored). */
export class GitHubLogin {
  constructor(
    private fetchFn: FetchFn,
    private web = "https://github.com",
    private api = "https://api.github.com",
  ) {}

  authorizeUrl(clientId: string, state: string, redirectUri: string): string {
    const q = new URLSearchParams({ client_id: clientId, state, redirect_uri: redirectUri, allow_signup: "false" });
    return `${this.web}/login/oauth/authorize?${q}`;
  }

  /** Exchanges the callback code and reads who the user is, their orgs and teams (best effort: needs Members: read). */
  async identify(code: string, clientId: string, clientSecret: string, redirectUri: string): Promise<GitHubIdentity> {
    const res = await this.fetchFn(`${this.web}/login/oauth/access_token`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": "ghaar" },
      body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code, redirect_uri: redirectUri }),
    });
    const tok = (await res.json()) as { access_token?: string; error?: string };
    if (!res.ok || !tok.access_token) throw new Error(`GitHub sign-in failed: ${tok.error ?? `HTTP ${res.status}`}`);
    const get = async <T>(path: string): Promise<T | null> => {
      const r = await this.fetchFn(`${this.api}${path}`, { headers: { Authorization: `Bearer ${tok.access_token}`, Accept: "application/vnd.github+json", "User-Agent": "ghaar" } });
      return r.ok ? ((await r.json()) as T) : null;
    };
    const user = await get<{ login: string }>("/user");
    if (!user?.login) throw new Error("GitHub sign-in failed: could not read the user");
    const orgs = (await get<{ login: string }[]>("/user/orgs?per_page=100")) ?? [];
    const teams = (await get<{ slug: string; organization: { login: string } }[]>("/user/teams?per_page=100")) ?? [];
    return { login: user.login, orgs: orgs.map((o) => o.login), teams: teams.map((t) => `${t.organization.login}/${t.slug}`) };
  }
}
