import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { SETTINGS } from "../src/settings-schema.ts";

// Guards the packaging invariants the orchestrator relies on at runtime.
const ROOT = join(import.meta.dir, "..");
const read = (f: string) => readFileSync(join(ROOT, f), "utf8");

describe("docker-compose.yml", () => {
  const compose = Bun.YAML.parse(read("docker-compose.yml")) as any;
  const svc = compose.services.orchestrator;

  test("container name is not reaped by ghaar-* hygiene", () => {
    expect(svc.container_name).toBeTruthy();
    expect(svc.container_name).not.toMatch(/^ghaar-/);
  });

  test("mounts the docker socket, data dir and the tmp dir at an identical path", () => {
    expect(svc.volumes).toContain("/var/run/docker.sock:/var/run/docker.sock");
    expect(svc.volumes).toContain("${HOST_DATA_DIR:-./data}:/data");
    const tmp = svc.volumes.find((v: string) => v.startsWith("${HOST_TMP_DIR"));
    const [src, dst] = tmp.split(/:(?=\$)/);
    expect(src).toBe(dst);
    // host paths are detected from the mounts, so nothing has to be set in the environment (#3)
    expect(svc.environment).toBeUndefined();
  });

  test("listens on all interfaces, maps to container 8080, allows jobs to finish on stop", () => {
    expect(svc.ports).toEqual(["0.0.0.0:${HOST_PORT:-8080}:8080"]);
    const m = /^(\d+)m$/.exec(svc.stop_grace_period)!;
    expect(Number(m[1])).toBeGreaterThan(loadConfig({}).maxJobMinutes);
  });
});

describe("Dockerfile", () => {
  const df = read("Dockerfile");

  test("ships docker CLI, tini, and the tools the orchestrator shells out to", () => {
    expect(df).toContain("COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker");
    for (const pkg of ["tar", "gzip", "coreutils", "tini"]) expect(df).toMatch(new RegExp(`install[^\\n]*\\b${pkg}\\b`));
    expect(df).toContain('ENTRYPOINT ["/usr/bin/tini", "--"]');
  });

  test("copies everything main.ts needs and sets runtime env", () => {
    for (const p of ["src", "ui", "hooks", "kill-all.sh"]) expect(df).toMatch(new RegExp(`^COPY ${p}\\b`, "m"));
    expect(df).toContain("DATA_DIR=/data");
    expect(df).toContain("HOOKS_DIR=/app/hooks");
    expect(df).toContain("EXPOSE 8080");
    expect(df).toContain("/healthz");
    expect(df).toContain('CMD ["bun", "run", "src/main.ts"]');
  });
});

describe(".env.example", () => {
  const keys = read(".env.example")
    .split("\n")
    .map((l) => /^#?\s*([A-Z_]+)=/.exec(l)?.[1])
    .filter(Boolean);

  test("documents every non-internal variable in the settings schema, and the schema covers every env var the app reads (#9)", () => {
    for (const def of SETTINGS.filter((s) => !s.internal)) expect(keys).toContain(def.env);
    const src = read("src/config.ts") + read("src/main.ts");
    const used = [...new Set([...src.matchAll(/env\.([A-Z_]+)/g)].map((m) => m[1]!))];
    expect(used.length).toBeGreaterThan(10);
    for (const k of used) expect(SETTINGS.map((s) => s.env)).toContain(k);
    expect(keys).toContain("HOST_PORT"); // compose-only
  });
});
