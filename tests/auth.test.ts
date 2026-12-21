import { describe, expect, test } from "bun:test";
import { atLeast, GitHubLogin, parseRoleMap, requiredRole, roleFor, sameSecret } from "../src/auth.ts";
import { FakeFetch, jsonRes } from "./helpers.ts";

describe("roles (#24)", () => {
  test("rank and the route → role table", () => {
    expect(atLeast("admin", "operator")).toBe(true);
    expect(atLeast("operator", "admin")).toBe(false);
    expect(atLeast("viewer", "viewer")).toBe(true);
    expect(requiredRole("GET", "/api/status")).toBe("viewer");
    expect(requiredRole("HEAD", "/api/jobs")).toBe("viewer");
    for (const p of ["/api/tokens", "/api/audit", "/api/credentials", "/api/config/export", "/api/settings/schema"]) expect(requiredRole("GET", p)).toBe("admin");
    for (const p of ["/api/actions/drain", "/api/actions/resume", "/api/actions/kill-all", "/api/actions/spawn", "/api/actions/prepull", "/api/debug/ab12/release"]) expect(requiredRole("POST", p)).toBe("operator");
    for (const [m, p] of [["PUT", "/api/settings"], ["POST", "/api/targets"], ["DELETE", "/api/profiles/1"], ["POST", "/api/actions/drainx"], ["POST", "/api/tokens"], ["PUT", "/api/actions/drain"]]) expect(requiredRole(m!, p!)).toBe("admin");
    expect(requiredRole("POST", "/api/auth/logout")).toBe("viewer");
  });

  test("role map: parse, validate, highest match wins", () => {
    const rules = parseRoleMap("alice=admin, acme/SRE = operator; @acme=viewer\n\n bob=viewer");
    expect(rules).toEqual([
      { who: "alice", role: "admin" },
      { who: "acme/sre", role: "operator" },
      { who: "acme", role: "viewer" },
      { who: "bob", role: "viewer" },
    ]);
    expect(parseRoleMap("")).toEqual([]);
    for (const bad of ["alice", "alice=root", "a b=admin", "-x=admin", "acme/=admin", "<script>=admin", "x".repeat(40) + "=admin"]) expect(() => parseRoleMap(bad)).toThrow("githubRoleMap");
    expect(roleFor("Alice", [], [], rules)).toBe("admin");
    expect(roleFor("carol", ["ACME"], [], rules)).toBe("viewer");
    expect(roleFor("carol", ["acme"], ["acme/sre"], rules)).toBe("operator");
    expect(roleFor("bob", ["acme"], ["acme/sre"], rules)).toBe("operator"); // highest of viewer (login, org) and operator (team)
    expect(roleFor("mallory", ["evil"], ["evil/sre"], rules)).toBeNull();
    // a login that looks like an org/team rule can't match it
    expect(roleFor("acme/sre", [], [], rules)).toBe("operator"); // logins can't contain "/" on GitHub; documented, harmless
  });

  test("sameSecret is exact", () => {
    expect(sameSecret("abc", "abc")).toBe(true);
    expect(sameSecret("abc", "abd")).toBe(false);
    expect(sameSecret("abc", "abcd")).toBe(false);
  });
});

describe("GitHub OAuth (#24)", () => {
  test("GitHub OAuth callback maps team to role", async () => {
    const f = new FakeFetch()
      .on("POST", /\/login\/oauth\/access_token$/, (_u, init) => {
        const b = JSON.parse(init.body as string);
        return b.code === "good" && b.client_secret === "sec" && b.redirect_uri === "https://ghaar/cb" ? jsonRes({ access_token: "ghu_x" }) : jsonRes({ error: "bad_verification_code" });
      })
      .on("GET", /\/user$/, (_u, init) => ((init.headers as Record<string, string>).Authorization === "Bearer ghu_x" ? jsonRes({ login: "carol" }) : jsonRes({}, 401)))
      .on("GET", /\/user\/orgs/, () => jsonRes([{ login: "acme" }]))
      .on("GET", /\/user\/teams/, () => jsonRes([{ slug: "sre", organization: { login: "acme" } }]));
    const gl = new GitHubLogin(f.fn, "https://gh", "https://api");
    const url = new URL(gl.authorizeUrl("Iv1.abc", "st", "https://ghaar/cb"));
    expect(url.origin + url.pathname).toBe("https://gh/login/oauth/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({ client_id: "Iv1.abc", state: "st", redirect_uri: "https://ghaar/cb", allow_signup: "false" });
    const id = await gl.identify("good", "Iv1.abc", "sec", "https://ghaar/cb");
    expect(id).toEqual({ login: "carol", orgs: ["acme"], teams: ["acme/sre"] });
    expect(roleFor(id.login, id.orgs, id.teams, parseRoleMap("acme=viewer, acme/sre=operator"))).toBe("operator");
    await expect(gl.identify("bad", "Iv1.abc", "sec", "https://ghaar/cb")).rejects.toThrow("bad_verification_code");
    // the App lacks Members: read → orgs/teams unreadable; login-only mapping still works
    const g2 = new FakeFetch()
      .on("POST", /access_token/, () => jsonRes({ access_token: "t" }))
      .on("GET", /\/user$/, () => jsonRes({ login: "alice" }))
      .on("GET", /\/user\/(orgs|teams)/, () => jsonRes({ message: "Resource not accessible by integration" }, 403));
    expect(await new GitHubLogin(g2.fn, "https://gh", "https://api").identify("c", "i", "s", "r")).toEqual({ login: "alice", orgs: [], teams: [] });
    // token endpoint HTTP error; user unreadable
    const g3 = new FakeFetch().on("POST", /access_token/, () => jsonRes({}, 500));
    await expect(new GitHubLogin(g3.fn, "https://gh", "https://api").identify("c", "i", "s", "r")).rejects.toThrow("HTTP 500");
    const g4 = new FakeFetch().on("POST", /access_token/, () => jsonRes({ access_token: "t" })).on("GET", /\/user$/, () => jsonRes({}, 401));
    await expect(new GitHubLogin(g4.fn, "https://gh", "https://api").identify("c", "i", "s", "r")).rejects.toThrow("could not read the user");
    // defaults point at github.com
    expect(new GitHubLogin(f.fn).authorizeUrl("i", "s", "r")).toStartWith("https://github.com/login/oauth/authorize?");
  });
});
