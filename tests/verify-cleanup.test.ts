import { describe, expect, test } from "bun:test";
import { credentialFiles, verifyCleanup, type CleanupOps } from "../src/verify-cleanup.ts";

function ops(left: { containers?: string[]; networks?: string[]; volumes?: string[]; dirs?: string[] } = {}) {
  const calls: string[] = [];
  const o: CleanupOps = {
    leftovers: async () => ({ containers: left.containers ?? [], networks: left.networks ?? [], volumes: left.volumes ?? [] }),
    remove: async (kind, names) => void calls.push(`${kind}: ${names.join(",")}`),
    dirsLeft: () => left.dirs ?? [],
    wipe: async (r) => void calls.push(`wipe ${r}`),
  };
  return { o, calls };
}

describe("post-job cleanup verification (#62)", () => {
  test("leftover sibling detected and removed", async () => {
    const { o, calls } = ops({ containers: ["postgres-svc", "redis-svc"] });
    const r = await verifyCleanup("ghaar-a", o);
    expect(r).toEqual({ ok: false, leftover: { containers: 2, networks: 0, volumes: 0, dirs: 0 }, errors: [] });
    expect(calls).toEqual(["containers: postgres-svc,redis-svc"]);
  });

  test("leftover network and volume detected", async () => {
    const { o, calls } = ops({ networks: ["github_network_x"], volumes: ["data1"], dirs: ["/data/runners/ghaar-a"] });
    const r = await verifyCleanup("ghaar-a", o);
    expect(r.leftover).toEqual({ containers: 0, networks: 1, volumes: 1, dirs: 1 });
    expect(calls).toEqual(["networks: github_network_x", "volumes: data1", "wipe ghaar-a"]); // containers first, then networks, volumes, dirs
    // removal errors are reported, not thrown
    const bad = ops({ volumes: ["busy"] });
    bad.o.remove = async () => {
      throw new Error("volume is in use");
    };
    expect((await verifyCleanup("ghaar-b", bad.o)).errors).toEqual(["volumes: volume is in use"]);
  });

  test("credential file in diff blocks cache commit", () => {
    const diff = ["C /root", "A /root/.docker/config.json", "A /workspace/actions-runner/.jit", "C /usr/lib/x", "A /home/u/.ssh/id_ed25519", "A /root/.npmrc", "A /tmp/notes.txt", "D /root/.netrc", "A /root/.aws/credentials", "A /root/.config/gh/hosts.yml"].join("\n");
    expect(credentialFiles(diff)).toEqual(["/root/.docker/config.json", "/workspace/actions-runner/.jit", "/home/u/.ssh/id_ed25519", "/root/.npmrc", "/root/.aws/credentials", "/root/.config/gh/hosts.yml"]);
    expect(credentialFiles("A /opt/hostedtoolcache/node\nC /usr/local/lib")).toEqual([]);
    expect(credentialFiles("")).toEqual([]);
  });

  test("clean job passes all checks", async () => {
    const { o, calls } = ops();
    expect(await verifyCleanup("ghaar-a", o)).toEqual({ ok: true, leftover: { containers: 0, networks: 0, volumes: 0, dirs: 0 }, errors: [] });
    expect(calls).toEqual([]);
  });
});
