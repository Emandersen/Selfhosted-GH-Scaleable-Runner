import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { appJwt, appManifest, APP_PERMISSIONS, GitHubApp, Tokens, type AppConfig } from "../src/github-app.ts";
import { GitHub, GitHubAuthError } from "../src/github.ts";
import { encrypt } from "../src/crypto.ts";
import { FakeFetch, jsonRes, tempDir, testStore } from "./helpers.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const CFG: AppConfig = { id: 42, slug: "ghaar-x", clientId: "Iv1.x", pem: PEM, htmlUrl: "https://gh/apps/ghaar-x" };
const NOW = 1_700_000_000_000;

function setup(opts: { configured?: boolean; autoAdd?: boolean } = {}) {
  const clock = { now: NOW };
  const store = testStore(() => clock.now);
  if (opts.autoAdd !== false) store.updateSettings({ autoAddNewRepos: true });
  const f = new FakeFetch();
  const gh = new GitHub(f.fn, "https://api");
  const app = new GitHubApp(store, gh, f.fn, () => clock.now, "https://api", "https://gh");
  if (opts.configured !== false) store.setGitHubApp(CFG);
  return { store, f, gh, app, clock, tokens: new Tokens(store, app) };
}

const decode = (s: string) => JSON.parse(Buffer.from(s, "base64url").toString());

describe("appManifest", () => {
  test("manifest requests actions: write so infra re-runs work (#70)", () => {
    // POST /repos/{repo}/actions/jobs/{id}/rerun is "Resource not accessible by integration" with actions: read
    expect(appManifest("http://localhost:8080").default_permissions).toMatchObject({ actions: "write" });
    // least privilege otherwise: no contents, secrets or workflows access
    expect(Object.keys(APP_PERMISSIONS).sort()).toEqual(["actions", "administration", "contents", "metadata", "organization_self_hosted_runners"]);
    expect(APP_PERMISSIONS.contents).toBe("read"); // never write (#63)
  });

  test("points GitHub back at this orchestrator and always subscribes to workflow_job", () => {
    const m = appManifest("https://ghr.example.com/");
    expect(m).toMatchObject({
      url: "https://ghr.example.com",
      redirect_url: "https://ghr.example.com/api/github-app/callback",
      setup_url: "https://ghr.example.com/api/github-app/setup",
      setup_on_update: true,
      public: false,
      default_permissions: APP_PERMISSIONS,
      hook_attributes: { url: "https://ghr.example.com/api/webhooks/github", active: true },
      default_events: ["workflow_job"],
    });
    expect(m.name).toBe("ghaar-ghr-example-com");
    expect(String(appManifest(`https://${"a".repeat(60)}.io`).name).length).toBe(34);
  });
});

describe("appJwt", () => {
  test("RS256 signed, backdated, <=10 min lifetime, issuer = app id", () => {
    const jwt = appJwt(42, PEM, NOW);
    const [h, p, s] = jwt.split(".");
    expect(decode(h!)).toEqual({ alg: "RS256", typ: "JWT" });
    const claims = decode(p!);
    expect(claims.iss).toBe("42");
    expect(claims.iat).toBe(NOW / 1000 - 60);
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
    expect(createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicKey, Buffer.from(s!, "base64url"))).toBe(true);
  });
});

describe("GitHubApp", () => {
  test("urls", () => {
    const { app } = setup();
    expect(app.manifestUrl("", "s t")).toBe("https://gh/settings/apps/new?state=s%20t");
    expect(app.manifestUrl("acme", "s")).toBe("https://gh/organizations/acme/settings/apps/new?state=s");
    expect(app.installUrl(CFG)).toBe("https://gh/apps/ghaar-x/installations/new");
  });

  test("convert saves the app (encrypted) and returns the webhook secret; failures throw", async () => {
    const { app, f, store } = setup({ configured: false });
    expect(app.config()).toBeNull();
    f.on("POST", /app-manifests\/good\/conversions$/, (_u, init) => {
      expect((init.headers as Record<string, string>).Authorization).toBeUndefined();
      return jsonRes({ id: 7, slug: "s", client_id: "c", pem: PEM, html_url: "https://gh/apps/s", webhook_secret: "whs", owner: { login: "me", type: "User" } }, 201);
    });
    f.on("POST", /app-manifests\/bad\/conversions$/, () => jsonRes({}, 404));
    const r = await app.convert("good");
    expect(r).toMatchObject({ id: 7, slug: "s", clientId: "c", htmlUrl: "https://gh/apps/s", webhookSecret: "whs", owner: { login: "me", type: "User" } });
    expect(app.settingsUrl(r)).toBe("https://gh/settings/apps/s/permissions");
    expect(app.settingsUrl({ ...r, owner: undefined })).toBe("https://gh/settings/apps/s/permissions");
    expect(app.config()!.pem).toBe(PEM);
    expect(store.getRaw("githubApps")).not.toContain("PRIVATE KEY");
    expect(app.config()!.webhookSecret).toBe("whs"); // per app (#75)
    await expect(app.convert("bad")).rejects.toThrow("GitHub App creation failed: HTTP 404");
  });

  test("listInstallations maps account type and repo selection, authenticating with the app JWT", async () => {
    const { app, f } = setup();
    f.on("GET", /\/app\/installations\?per_page=100$/, (_u, init) => {
      expect((init.headers as Record<string, string>).Authorization).toMatch(/^Bearer ey/);
      return jsonRes([
        { id: 1, account: { login: "acme", type: "Organization" }, repository_selection: "selected" },
        { id: 2, account: { login: "me", type: "User" }, repository_selection: "all" },
      ]);
    });
    expect(await app.listInstallations(CFG)).toEqual([
      { id: 1, account: "acme", type: "Organization", selection: "selected" },
      { id: 2, account: "me", type: "User", selection: "all" },
    ]);
  });

  test("installation tokens are cached until 5 minutes before expiry; null without an app", async () => {
    const { app, f, clock } = setup();
    let n = 0;
    f.on("POST", /\/app\/installations\/9\/access_tokens$/, () => jsonRes({ token: `ghs_${++n}`, expires_at: new Date(clock.now + 3600_000).toISOString() }, 201));
    expect(await app.installationToken(9)).toBe("ghs_1");
    clock.now += 50 * 60_000;
    expect(await app.installationToken(9)).toBe("ghs_1");
    clock.now += 6 * 60_000;
    expect(await app.installationToken(9)).toBe("ghs_2");
    app.disconnect();
    expect(await app.installationToken(9)).toBeNull();
  });

  test("installationRepos paginates and skips archived repos", async () => {
    const { app, f } = setup();
    const page1 = Array.from({ length: 100 }, (_, i) => ({ full_name: `me/r${i}`, archived: i === 0 }));
    f.on("GET", /installation\/repositories\?per_page=100&page=1$/, () => jsonRes({ repositories: page1 }));
    f.on("GET", /installation\/repositories\?per_page=100&page=2$/, () => jsonRes({ repositories: [{ full_name: "me/last", archived: false }] }));
    const repos = await app.installationRepos("ghs");
    expect(repos).toHaveLength(100);
    expect(repos[0]).toBe("me/r1");
    expect(repos.at(-1)).toBe("me/last");
  });

  test("sync creates credentials + targets, is idempotent, and only re-points targets without a working credential", async () => {
    const { app, f, store, tokens } = setup();
    expect((await setup({ configured: false }).app.sync().catch((e) => e)).message).toBe("no GitHub App is connected");
    f.on("GET", /\/app\/installations/, () =>
      jsonRes([
        { id: 1, account: { login: "acme", type: "Organization" }, repository_selection: "all" },
        { id: 2, account: { login: "me", type: "User" }, repository_selection: "selected" },
      ]),
    );
    f.on("POST", /installations\/2\/access_tokens/, () => jsonRes({ token: "ghs_me", expires_at: new Date(NOW + 3600_000).toISOString() }));
    f.on("GET", /installation\/repositories/, () =>
      jsonRes({ repositories: [{ full_name: "me/a", archived: false }, { full_name: "me/b", archived: false }, { full_name: "me/c", archived: false }] }),
    );
    // me/b already exists with its own PAT; me/c exists but its credential was deleted
    const own = store.createCredential("own", "ghp_own");
    store.createTarget({ kind: "repo", name: "me/b", profileId: 1, credentialId: own.id, maxConcurrency: 1, minWarm: 0, enabled: true });
    const tmp = store.createCredential("tmp", "x");
    const c = store.createTarget({ kind: "repo", name: "me/c", profileId: 1, credentialId: tmp.id, maxConcurrency: 1, minWarm: 0, enabled: true });
    store.db.query("UPDATE targets SET credential_id = NULL WHERE id = ?").run(c.id);
    store.deleteCredential(tmp.id);

    const r = await app.sync();
    expect(r.added).toEqual(["acme", "me/a"]);
    expect(r.installations).toHaveLength(2);
    const byName = Object.fromEntries(store.listTargets().map((t) => [t.name, t]));
    expect(byName.acme).toMatchObject({ kind: "org", profileId: store.universalProfile().id, maxConcurrency: 2, enabled: true });
    expect(byName["me/b"]!.credentialId).toBe(own.id);
    expect(byName["me/c"]!.credentialId).toBe(byName["me/a"]!.credentialId);
    expect(tokens.isApp(byName.acme!.credentialId)).toBe(true);
    expect(tokens.isApp(own.id)).toBe(false);
    expect(await tokens.get(byName["me/a"]!.credentialId)).toBe("ghs_me");
    expect(store.listCredentials().filter((x) => x.kind === "app").map((x) => x.name)).toEqual(["GitHub App · acme", "GitHub App · me"]);

    expect((await app.sync()).added).toEqual([]);
    expect(store.listCredentials()).toHaveLength(3);
    expect(store.listTargets()).toHaveLength(4);
  });

  test("sync caps default concurrency at GLOBAL_MAX_RUNNERS", async () => {
    const { app, f, store } = setup();
    store.updateSettings({ globalMaxRunners: 1 });
    f.on("GET", /\/app\/installations/, () => jsonRes([{ id: 1, account: { login: "acme", type: "Organization" }, repository_selection: "all" }]));
    await app.sync();
    expect(store.listTargets()[0]!.maxConcurrency).toBe(1);
  });
});

describe("Tokens", () => {
  test("null / PAT / installation token; mint errors propagate", async () => {
    const { tokens, store, f } = setup();
    expect(await tokens.get(null)).toBeNull();
    expect(await tokens.get(999)).toBeNull();
    expect(tokens.isApp(null)).toBe(false);
    const p = store.createCredential("p", "ghp_1");
    expect(await tokens.get(p.id)).toBe("ghp_1");
    const a = store.upsertAppCredential("app", 5);
    f.on("POST", /installations\/5\/access_tokens/, () => jsonRes({ message: "Bad credentials" }, 401));
    await expect(tokens.get(a)).rejects.toBeInstanceOf(GitHubAuthError);
  });
});

describe("Store: GitHub App credentials", () => {
  test("upsert by installation, PAT overwrite converts to PAT, app config encrypted round-trip", () => {
    const s = testStore();
    const id = s.upsertAppCredential("GitHub App · a", 11);
    expect(s.upsertAppCredential("GitHub App · renamed", 11)).toBe(id);
    expect(s.listCredentials()).toEqual([{ id, name: "GitHub App · renamed", createdAt: expect.any(Number), kind: "app" }]);
    expect(s.getCredentialSource(id)).toEqual({ installationId: 11 });
    expect(s.hasCredential(id)).toBe(true);
    expect(s.hasCredential(null)).toBe(false);
    expect(s.hasCredential(999)).toBe(false);
    s.updateCredentialToken(id, "ghp_now");
    expect(s.getCredentialSource(id)).toEqual({ token: "ghp_now" });
    expect(s.getGitHubApp()).toBeNull();
    s.setGitHubApp(CFG);
    expect(s.getGitHubApp()).toEqual(CFG);
    s.clearGitHubApp();
    expect(s.getGitHubApp()).toBeNull();
  });

  test("migrates a pre-GitHub-App database in place", () => {
    const path = join(tempDir(), "old.sqlite");
    const old = new Database(path, { create: true });
    old.exec("CREATE TABLE credentials (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, token_enc TEXT NOT NULL, created_at INTEGER NOT NULL)");
    old.close();
    const s = testStore(Date.now, path);
    expect(s.upsertAppCredential("x", 1)).toBe(1);
    s.close();
    expect(testStore(Date.now, path).listCredentials()[0]!.kind).toBe("app");
  });
});

describe("sync keeps targets consistent with GitHub access (#14)", () => {
  test("revoked repos are disabled with a reason; restored access re-enables; user-disabled and PAT targets are untouched", async () => {
    const { app, f, store } = setup();
    let repos = ["me/a", "me/b"];
    f.on("GET", /\/app\/installations/, () => jsonRes([{ id: 2, account: { login: "me", type: "User" }, repository_selection: "selected" }]));
    f.on("POST", /installations\/2\/access_tokens/, () => jsonRes({ token: "ghs", expires_at: new Date(NOW + 3600_000).toISOString() }));
    f.on("GET", /installation\/repositories/, () => jsonRes({ repositories: repos.map((full_name) => ({ full_name, archived: false })) }));
    const pat = store.createCredential("pat", "ghp");
    store.createTarget({ kind: "repo", name: "me/pat-only", profileId: 1, credentialId: pat.id, maxConcurrency: 1, minWarm: 0, enabled: true });
    await app.sync();
    // user disables me/a themselves
    const a = store.listTargets().find((t) => t.name === "me/a")!;
    store.updateTarget(a.id, { ...a, enabled: false });

    repos = []; // all access revoked
    const r = await app.sync();
    expect(r.disabled).toEqual(["me/b"]);
    const byName = () => Object.fromEntries(store.listTargets().map((t) => [t.name, t]));
    expect(byName()["me/b"]).toMatchObject({ enabled: false, disabledReason: "GitHub App access revoked on GitHub" });
    expect(byName()["me/a"]).toMatchObject({ enabled: false, disabledReason: null });
    expect(byName()["me/pat-only"]).toMatchObject({ enabled: true, disabledReason: null });
    expect((await app.sync()).disabled).toEqual([]); // idempotent

    repos = ["me/a", "me/b"]; // access restored
    const r2 = await app.sync();
    expect(r2.reenabled).toEqual(["me/b"]);
    expect(byName()["me/b"]).toMatchObject({ enabled: true, disabledReason: null });
    expect(byName()["me/a"]!.enabled).toBe(false); // the user's choice stands
  });

  test("a user edit clears the sync reason (target becomes user-controlled)", async () => {
    const { store } = setup();
    const t = store.createTarget({ kind: "repo", name: "x/y", profileId: 1, credentialId: null, maxConcurrency: 1, minWarm: 0, enabled: true });
    store.setTargetSyncState(t.id, false, "why");
    expect(store.listTargets()[0]!.disabledReason).toBe("why");
    store.updateTarget(t.id, { ...t, enabled: false });
    expect(store.listTargets()[0]!.disabledReason).toBeNull();
  });
});

describe("repo picker (#4)", () => {
  function picker() {
    const c = setup({ autoAdd: false });
    c.f.on("GET", /\/app\/installations/, () =>
      jsonRes([
        { id: 1, account: { login: "acme", type: "Organization" }, repository_selection: "all" },
        { id: 2, account: { login: "me", type: "User" }, repository_selection: "selected" },
      ]),
    );
    c.f.on("POST", /installations\/\d+\/access_tokens/, (u) => jsonRes({ token: `ghs_${u.split("/").at(-2)}`, expires_at: new Date(NOW + 3600_000).toISOString() }));
    c.f.on("GET", /installation\/repositories/, (_u, init) =>
      jsonRes({ repositories: ((init.headers as Record<string, string>).Authorization === "Bearer ghs_1" ? ["acme/api"] : ["me/a", "me/b"]).map((full_name) => ({ full_name, archived: false })) }),
    );
    return c;
  }

  test("sync without auto-add never creates targets; available() lists orgs (whole-org entry) and repos with their target", async () => {
    const c = picker();
    expect((await c.app.sync()).added).toEqual([]);
    expect(c.store.listTargets()).toEqual([]);
    const t = c.store.createTarget({ kind: "repo", name: "me/a", profileId: 1, credentialId: null, maxConcurrency: 1, minWarm: 0, enabled: false });
    expect(await c.app.available()).toEqual([
      { installationId: 1, account: "acme", type: "Organization", entries: [
        { kind: "org", name: "acme", installationId: 1, targetId: null, enabled: null },
        { kind: "repo", name: "acme/api", installationId: 1, targetId: null, enabled: null },
      ] },
      { installationId: 2, account: "me", type: "User", entries: [
        { kind: "repo", name: "me/a", installationId: 2, targetId: t.id, enabled: false },
        { kind: "repo", name: "me/b", installationId: 2, targetId: null, enabled: null },
      ] },
    ]);
    await expect(setup({ configured: false }).app.available()).rejects.toThrow("no GitHub App is connected");
  });

  test("select() adds only accessible picks, skips existing/duplicates, uses the installation's credential", async () => {
    const c = picker();
    c.store.createTarget({ kind: "repo", name: "me/a", profileId: 1, credentialId: null, maxConcurrency: 1, minWarm: 0, enabled: true });
    const added = await c.app.select([{ kind: "org", name: "acme" }, { kind: "repo", name: "me/b" }, { kind: "repo", name: "me/b" }, { kind: "repo", name: "me/a" }], 1);
    expect(added).toEqual(["acme", "me/b"]);
    const acme = c.store.listTargets().find((t) => t.name === "acme")!;
    expect(acme).toMatchObject({ kind: "org", enabled: true, profileId: 1 });
    expect(c.store.getCredentialSource(acme.credentialId)).toEqual({ installationId: 1 });
    await expect(c.app.select([{ kind: "repo", name: "evil/x" }], 1)).rejects.toThrow("evil/x is not accessible to the GitHub App");
    await expect(c.app.select([{ kind: "repo", name: "acme" }], 1)).rejects.toThrow("not accessible"); // kind must match too
  });
});

describe("org installation (#2)", () => {
  test("org installation with selected repos only lists accessible repos", async () => {
    // Recorded live (see fixture): an installation token sees /installation/repositories = the selection.
    const fixture = await Bun.file(join(import.meta.dir, "fixtures/installation-repositories.json")).json();
    const page2 = Array.from({ length: 100 }, (_, i) => ({ full_name: `acme/p${i}`, archived: false, owner: { login: "ACME" } }));
    const f = new FakeFetch()
      .on("GET", /\/installation\/repositories\?per_page=100&page=1$/, () => jsonRes({ ...fixture, repositories: [...fixture.repositories, ...page2.slice(0, 97)] }))
      .on("GET", /\/installation\/repositories\?per_page=100&page=2$/, () => jsonRes({ repositories: [] }))
      // must never be used with an installation token: it also returns unselected public repos
      .on("GET", /\/orgs\/acme\/repos/, () => jsonRes([{ full_name: "acme/public-not-selected", archived: false }]));
    const gh = new GitHub(f.fn, "https://api");
    const org = { id: 9, kind: "org", name: "acme" } as Parameters<GitHub["reposFor"]>[0];
    const repos = await gh.reposFor(org, "ghs_installationtoken");
    expect(repos[0]).toBe("acme/selected-app");
    expect(repos).toHaveLength(98); // selected-app + 97 paged; archived + other owner's repo dropped
    expect(repos).not.toContain("acme/selected-old");
    expect(repos).not.toContain("Emandersen/Selfhosted-GH-Scaleable-Runner");
    expect(repos).not.toContain("acme/public-not-selected");
    expect(f.calls.some((c) => c.url.includes("/orgs/acme/repos"))).toBe(false);
    // a PAT still lists the org's repos
    const pat = await new GitHub(f.fn, "https://api").reposFor(org, "ghp_pat");
    expect(pat).toEqual(["acme/public-not-selected"]);
  });
});

describe("multiple GitHub Apps (#75)", () => {
  const ORG_APP: AppConfig = { id: 7, slug: "ghaar-org", clientId: "Iv1.o", pem: PEM, htmlUrl: "https://gh/apps/ghaar-org", owner: { login: "acme", type: "Organization" }, webhookSecret: "orgsec" };
  const iss = (init: RequestInit) => decode(String((init.headers as Record<string, string>).Authorization).replace(/^Bearer /, "").split(".")[1]!).iss;

  function twoApps() {
    const c = setup();
    c.store.setGitHubApp(ORG_APP);
    // each app's JWT only lists its own installations
    c.f.on("GET", /\/app\/installations\?per_page=100$/, (_u, init) =>
      jsonRes(iss(init) === "42" ? [{ id: 100, account: { login: "me", type: "User" }, repository_selection: "selected" }] : [{ id: 200, account: { login: "acme", type: "Organization" }, repository_selection: "all" }]),
    );
    c.f.on("POST", /\/app\/installations\/(100|200)\/access_tokens$/, (u, init) => jsonRes({ token: `ghs_${/(\d+)\/access/.exec(u)![1]}_by_${iss(init)}`, expires_at: new Date(NOW + 3600_000).toISOString() }, 201));
    c.f.on("GET", /\/installation\/repositories/, () => jsonRes({ repositories: [{ full_name: "me/tool", archived: false }] }));
    return c;
  }

  test("store keeps a list; the single-app key of older versions is read and migrated on the next write", () => {
    const s = testStore();
    expect(s.getGitHubApps()).toEqual([]);
    s.setRaw("githubApp", encrypt((s as any).key, JSON.stringify(CFG)));
    expect(s.getGitHubApps()).toEqual([CFG]);
    s.setGitHubApp(ORG_APP);
    expect(s.getRaw("githubApp")).toBeNull();
    expect(s.getGitHubApps()).toEqual([CFG, ORG_APP]);
    s.setGitHubApp({ ...CFG, slug: "renamed" }); // same id: replaced in place
    expect(s.getGitHubApps().map((a) => a.slug)).toEqual(["renamed", "ghaar-org"]);
    s.removeGitHubApp(42);
    expect(s.getGitHubApp()).toEqual(ORG_APP);
    // a legacy key that duplicates a listed app isn't shown twice
    s.setRaw("githubApp", encrypt((s as any).key, JSON.stringify(ORG_APP)));
    expect(s.getGitHubApps()).toEqual([ORG_APP]);
    s.clearGitHubApp();
    expect(s.getGitHubApps()).toEqual([]);
  });

  test("tokens are minted by the app that owns the installation; sync and the picker cover every app", async () => {
    const c = twoApps();
    expect(await c.app.installationToken(200)).toBe("ghs_200_by_7");
    expect(await c.app.installationToken(100)).toBe("ghs_100_by_42");
    expect(await c.app.installationToken(999)).toBeNull(); // nobody's installation, with two apps connected
    const r = await c.app.sync();
    expect(r.installations.map((i) => i.account)).toEqual(["me", "acme"]);
    expect(c.store.listTargets().map((t) => t.name).sort()).toEqual(["acme", "me/tool"]);
    expect((await c.app.available()).map((i) => i.account)).toEqual(["me", "acme"]);
    expect(c.app.byId(7)?.slug).toBe("ghaar-org");
    expect(c.app.byId(1)).toBeNull();
    expect(c.app.oauthConfig()).toBeNull();
    c.store.setGitHubApp({ ...ORG_APP, clientSecret: "s".repeat(40) });
    expect(c.app.oauthConfig()?.id).toBe(7);
  });

  test("disconnecting one app keeps the other; disconnecting all clears them", async () => {
    const c = twoApps();
    c.app.disconnect(42);
    expect(c.app.configs().map((a) => a.id)).toEqual([7]);
    c.app.disconnect();
    expect(c.app.configs()).toEqual([]);
    await expect(c.app.sync()).rejects.toThrow("no GitHub App is connected");
    await expect(c.app.available()).rejects.toThrow("no GitHub App is connected");
  });
});
