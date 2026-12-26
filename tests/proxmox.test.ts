import { describe, expect, test } from "bun:test";
import type { FetchFn } from "../src/github.ts";
import { agentJoinCommand, ProxmoxClient, type ProxmoxSettings, VmProvider } from "../src/proxmox.ts";

const S: ProxmoxSettings = { proxmoxUrl: "https://pve:8006/", proxmoxTokenId: "ghaar@pve!r", proxmoxSecret: "s3", proxmoxNode: "pve", proxmoxTemplate: 9000, proxmoxMaxVms: 2, proxmoxIdleMinutes: 10, proxmoxJoinUrl: "https://ghaar.lan:8443" };

/** A fake Proxmox API. `task` decides each task's status; `fail` makes a path answer 500. */
function pve(opts: { task?: (upid: string, n: number) => { status: string; exitstatus?: string }; fail?: RegExp; agentDownFor?: number } = {}) {
  const calls: string[] = [];
  const bodies: Record<string, unknown> = {};
  const polls = new Map<string, number>();
  let pings = 0;
  const fetch = (async (url: string, init: RequestInit) => {
    const path = url.replace("https://pve:8006/api2/json", "");
    const key = `${init.method} ${path}`;
    calls.push(key);
    if (init.body) bodies[key] = JSON.parse(String(init.body));
    expect((init.headers as Record<string, string>).Authorization).toBe("PVEAPIToken=ghaar@pve!r=s3");
    if (opts.fail?.test(key)) return new Response("boom", { status: 500 });
    const data = (d: unknown) => Response.json({ data: d });
    if (path === "/cluster/nextid") return data("101");
    const t = /\/tasks\/([^/]+)\/status$/.exec(path);
    if (t) {
      const upid = decodeURIComponent(t[1]!);
      const n = (polls.get(upid) ?? 0) + 1;
      polls.set(upid, n);
      return data(opts.task?.(upid, n) ?? { status: "stopped", exitstatus: "OK" });
    }
    if (path.endsWith("/agent/ping")) return ++pings <= (opts.agentDownFor ?? 0) ? new Response("not running", { status: 500 }) : data(null);
    if (path.endsWith("/config") || path.endsWith("/agent/exec")) return data(null);
    return data(`UPID:${key}`);
  }) as unknown as FetchFn;
  return { fetch, calls, bodies };
}
const noSleep = async () => {};

describe("Proxmox client (#91)", () => {
  test("create = linked clone, size, start; exec waits for the guest agent; destroy stops then purges", async () => {
    const p = pve({ agentDownFor: 2, task: (u, n) => (u.includes("clone") && n === 1 ? { status: "running" } : { status: "stopped", exitstatus: "OK" }) });
    const c = new ProxmoxClient(S, p.fetch, noSleep);
    expect(await c.nextId()).toBe(101);
    await c.create(101, "vm-101", 1.5, 3000.2);
    expect(p.bodies["POST /nodes/pve/qemu/9000/clone"]).toEqual({ newid: 101, name: "vm-101", full: 0 });
    expect(p.bodies["POST /nodes/pve/qemu/101/config"]).toEqual({ cores: 2, memory: 3001, tags: "ghaar" });
    expect(p.calls.filter((c) => c.includes("clone/status") || c.includes("qemu%2F9000%2Fclone"))).toHaveLength(2); // polled twice
    await c.exec(101, ["sh", "-c", "echo hi"]);
    expect(p.calls.filter((c) => c.endsWith("/agent/ping"))).toHaveLength(3);
    expect(p.bodies["POST /nodes/pve/qemu/101/agent/exec"]).toEqual({ command: ["sh", "-c", "echo hi"] });
    await c.destroy(101);
    expect(p.calls.slice(-4)).toEqual([
      "POST /nodes/pve/qemu/101/status/stop",
      expect.stringContaining("/tasks/"),
      "DELETE /nodes/pve/qemu/101?purge=1&destroy-unreferenced-disks=1",
      expect.stringContaining("/tasks/"),
    ]);
  });

  test("failures: API errors, failed or slow tasks, a guest agent that never answers; destroy tolerates a stopped VM", async () => {
    await expect(new ProxmoxClient(S, pve({ fail: /nextid/ }).fetch, noSleep).nextId()).rejects.toThrow("Proxmox 500 for GET /cluster/nextid: boom");
    const failed = new ProxmoxClient(S, pve({ task: () => ({ status: "stopped", exitstatus: "clone failed: no space" }) }).fetch, noSleep);
    await expect(failed.create(1, "vm-1", 1, 512)).rejects.toThrow("Proxmox task failed: clone failed: no space");
    const slow = new ProxmoxClient(S, pve({ task: () => ({ status: "running" }) }).fetch, noSleep);
    await expect(slow.waitTask("u", 4000)).rejects.toThrow("Proxmox task timed out");
    await expect(new ProxmoxClient(S, pve({ agentDownFor: 99 }).fetch, noSleep).exec(1, ["true"], 6000)).rejects.toThrow("guest agent of VM 1 never answered: Proxmox 500");
    const stopped = pve({ fail: /status\/stop/ });
    await new ProxmoxClient(S, stopped.fetch, noSleep).destroy(5);
    expect(stopped.calls.at(-2)).toBe("DELETE /nodes/pve/qemu/5?purge=1&destroy-unreferenced-disks=1");
    // default sleep is Bun.sleep (a finished task needs none)
    await new ProxmoxClient(S, pve().fetch).waitTask("u");
  });

  test("join command (shared with the UI's node join)", () => {
    expect(agentJoinCommand("img", "https://c", "tok", "")).toEndWith("img ghaar agent --join https://c --token tok");
    expect(agentJoinCommand("img", "https://c", "tok", "AB:CD")).toEndWith("--token tok --tls-fingerprint AB:CD");
  });
});

describe("VM provider (#91)", () => {
  function setup(over: Partial<ProxmoxSettings> = {}, p = pve()) {
    let now = 0;
    const logs: string[] = [];
    const nodes: string[] = [];
    const busy = new Set<string>();
    const vm = new VmProvider({
      settings: () => ({ ...S, ...over }),
      fetch: p.fetch,
      sleep: noSleep,
      nodes: { createNode: (n) => (nodes.push(n.name), { joinToken: `join-${n.name}` }), deleteNodeByName: (n) => void nodes.splice(nodes.indexOf(n), 1) },
      agentImage: "ghcr.io/x/ghaar",
      agentTlsFingerprint: "",
      busy: (n) => busy.has(n),
      log: (l) => logs.push(l),
      now: () => now,
    });
    return { vm, p, logs, nodes, busy, tick: (ms: number) => (now += ms) };
  }
  const settle = (vm: VmProvider) => (vm as unknown as { provisioning: Promise<void> | null }).provisioning;

  test("off unless fully configured", () => {
    for (const over of [{ proxmoxMaxVms: 0 }, { proxmoxJoinUrl: "" }, { proxmoxUrl: "" }, { proxmoxTokenId: "" }, { proxmoxSecret: "" }, { proxmoxNode: "" }, { proxmoxTemplate: 0 }]) expect(setup(over).vm.request(2, 4096)).toBeNull();
  });

  test("provisions one VM at a time for a job, joins it, reaps it after the idle timeout", async () => {
    const { vm, p, logs, nodes, busy, tick } = setup();
    expect(vm.request(2, 6144)).toBe("provisioning a VM (2 CPU / 6.0 GB)");
    expect(vm.request(2, 6144)).toBe("provisioning a VM for queued jobs");
    await settle(vm);
    expect(nodes).toEqual(["vm-101"]);
    expect((p.bodies["POST /nodes/pve/qemu/101/agent/exec"] as { command: string[] }).command[2]).toContain("ghaar agent --join https://ghaar.lan:8443 --token join-vm-101");
    expect(logs).toEqual(["[ghaar] proxmox: creating vm-101 (2 CPU / 6144 MB)", "[ghaar] proxmox: vm-101 started and is joining"]);
    busy.add("vm-101");
    tick(20 * 60_000);
    await vm.reapIdle();
    expect(vm.vms.size).toBe(1); // busy resets the idle clock
    busy.clear();
    tick(9 * 60_000);
    await vm.reapIdle();
    expect(vm.vms.size).toBe(1);
    tick(60_000);
    await vm.reapIdle();
    expect(vm.vms.size).toBe(0);
    expect(nodes).toEqual([]);
    expect(p.calls).toContain("DELETE /nodes/pve/qemu/101?purge=1&destroy-unreferenced-disks=1");
    expect(logs.at(-1)).toBe("[ghaar] proxmox: vm-101 idle for 10 min, destroying it");
  });

  test("quota; a failed provision cleans up; a failed destroy is logged", async () => {
    const one = setup({ proxmoxMaxVms: 1 });
    one.vm.request(1, 1024);
    await settle(one.vm);
    expect(one.vm.request(1, 1024)).toBeNull(); // quota used
    const bad = setup({}, pve({ fail: /agent\/exec|qemu\/101\?purge/ }));
    bad.vm.request(1, 1024);
    await settle(bad.vm);
    expect(bad.vm.vms.size).toBe(0);
    expect(bad.nodes).toEqual([]);
    expect(bad.logs).toContain("[ghaar] error: proxmox: Proxmox 500 for POST /nodes/pve/qemu/101/agent/exec: boom");
    expect(bad.logs.at(-1)).toBe("[ghaar] error: proxmox: couldn't destroy VM 101: Proxmox 500 for DELETE /nodes/pve/qemu/101?purge=1&destroy-unreferenced-disks=1: boom");
    const noId = setup({}, pve({ fail: /nextid/ }));
    noId.vm.request(1, 1024);
    await settle(noId.vm);
    expect(noId.logs).toEqual(["[ghaar] error: proxmox: Proxmox 500 for GET /cluster/nextid: boom"]);
  });
});
