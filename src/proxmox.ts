/**
 * Elastic VM nodes on Proxmox (#91): when no node has room for a job, clone a template VM sized for it, start it,
 * and run GHAAR's own join command inside it (QEMU guest agent); idle VMs are destroyed again. The template
 * needs Docker and qemu-guest-agent; everything else (the agent image) comes with the join command.
 */
import type { FetchFn } from "./github.ts";

/** The shell command a new node runs to join this controller (shown in the UI; run in Proxmox VMs). */
export function agentJoinCommand(agentImage: string, origin: string, token: string, fingerprint: string): string {
  return [
    "docker run -d --name ghaar_agent --restart unless-stopped",
    "-v /var/run/docker.sock:/var/run/docker.sock",
    "-v /srv/ghaar-agent:/data -e HOST_DATA_DIR=/srv/ghaar-agent",
    "-v /tmp/ghaar:/tmp/ghaar -e HOST_TMP_DIR=/tmp/ghaar",
    `${agentImage} ghaar agent --join ${origin} --token ${token}${fingerprint ? ` --tls-fingerprint ${fingerprint}` : ""}`,
  ].join(" \\\n  ");
}

export interface ProxmoxSettings {
  proxmoxUrl: string;
  proxmoxTokenId: string;
  proxmoxSecret: string;
  proxmoxNode: string;
  proxmoxTemplate: number;
  /** 0 = off. */
  proxmoxMaxVms: number;
  proxmoxIdleMinutes: number;
  /** The URL VMs reach this controller at (the join command's --join). */
  proxmoxJoinUrl: string;
}

export class ProxmoxClient {
  constructor(
    private s: ProxmoxSettings,
    private fetchFn: FetchFn,
    private sleep: (ms: number) => Promise<void> = Bun.sleep,
  ) {}

  /** JSON in and out (Proxmox VE 7+ accepts JSON request bodies). */
  private async req<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.fetchFn(`${this.s.proxmoxUrl.replace(/\/+$/, "")}/api2/json${path}`, {
      method,
      headers: { Authorization: `PVEAPIToken=${this.s.proxmoxTokenId}=${this.s.proxmoxSecret}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!res.ok) throw new Error(`Proxmox ${res.status} for ${method} ${path}: ${(await res.text()).slice(0, 200)}`);
    return ((await res.json()) as { data: T }).data;
  }

  private node(path: string): string {
    return `/nodes/${encodeURIComponent(this.s.proxmoxNode)}${path}`;
  }

  async nextId(): Promise<number> {
    return Number(await this.req<string>("GET", "/cluster/nextid"));
  }

  /** Waits for a task (UPID) to finish; throws if it failed or took too long. */
  async waitTask(upid: string, timeoutMs = 300_000): Promise<void> {
    for (let waited = 0; waited <= timeoutMs; waited += 2000) {
      const t = await this.req<{ status: string; exitstatus?: string }>("GET", this.node(`/tasks/${encodeURIComponent(upid)}/status`));
      if (t.status === "stopped") {
        if (t.exitstatus !== "OK") throw new Error(`Proxmox task failed: ${t.exitstatus}`);
        return;
      }
      await this.sleep(2000);
    }
    throw new Error("Proxmox task timed out");
  }

  /** Linked clone of the template (fast, thin), sized, tagged and started. */
  async create(vmid: number, name: string, cpu: number, memMb: number): Promise<void> {
    await this.waitTask(await this.req<string>("POST", this.node(`/qemu/${this.s.proxmoxTemplate}/clone`), { newid: vmid, name, full: 0 }));
    await this.req("POST", this.node(`/qemu/${vmid}/config`), { cores: Math.max(1, Math.ceil(cpu)), memory: Math.max(512, Math.ceil(memMb)), tags: "ghaar" });
    await this.waitTask(await this.req<string>("POST", this.node(`/qemu/${vmid}/status/start`)));
  }

  /** Runs a command in the guest once its agent answers (the VM boots meanwhile). */
  async exec(vmid: number, command: string[], timeoutMs = 300_000): Promise<void> {
    for (let waited = 0; ; waited += 3000) {
      try {
        await this.req("POST", this.node(`/qemu/${vmid}/agent/ping`), {});
        break;
      } catch (e) {
        if (waited >= timeoutMs) throw new Error(`guest agent of VM ${vmid} never answered: ${(e as Error).message}`);
        await this.sleep(3000);
      }
    }
    await this.req("POST", this.node(`/qemu/${vmid}/agent/exec`), { command });
  }

  async destroy(vmid: number): Promise<void> {
    try {
      await this.waitTask(await this.req<string>("POST", this.node(`/qemu/${vmid}/status/stop`)));
    } catch {
      // already stopped (or gone): deleting below decides
    }
    await this.waitTask(await this.req<string>("DELETE", this.node(`/qemu/${vmid}?purge=1&destroy-unreferenced-disks=1`)));
  }
}

export interface VmProviderDeps {
  settings: () => ProxmoxSettings;
  fetch: FetchFn;
  sleep?: (ms: number) => Promise<void>;
  nodes: { createNode(n: { name: string; maxRunners: number; labels: string[] }): { joinToken: string }; deleteNodeByName(name: string): void };
  /** Agent image and TLS fingerprint for the join command. */
  agentImage: string;
  agentTlsFingerprint: string;
  /** Whether a node currently runs any runner. */
  busy: (name: string) => boolean;
  log: (line: string) => void;
  now?: () => number;
}

interface Vm {
  vmid: number;
  name: string;
  idleSince: number;
  ready: boolean;
}

export class VmProvider {
  readonly vms = new Map<string, Vm>();
  private provisioning: Promise<void> | null = null;
  private now: () => number;

  constructor(private d: VmProviderDeps) {
    this.now = d.now ?? Date.now;
  }

  enabled(): boolean {
    const s = this.d.settings();
    return s.proxmoxMaxVms > 0 && !!s.proxmoxJoinUrl && !!s.proxmoxUrl && !!s.proxmoxTokenId && !!s.proxmoxSecret && !!s.proxmoxNode && s.proxmoxTemplate > 0;
  }

  /**
   * A job found no node with room: start one VM sized for it unless one is already being provisioned or the
   * quota is used up. Returns a waiting reason, or null when nothing will happen.
   */
  request(cpu: number, memMb: number): string | null {
    if (!this.enabled()) return null;
    if (this.provisioning) return "provisioning a VM for queued jobs";
    if (this.vms.size >= this.d.settings().proxmoxMaxVms) return null;
    this.provisioning = this.provision(cpu, memMb).finally(() => (this.provisioning = null));
    return `provisioning a VM (${Math.ceil(cpu)} CPU / ${(memMb / 1024).toFixed(1)} GB)`;
  }

  private async provision(cpu: number, memMb: number): Promise<void> {
    const s = this.d.settings();
    const client = new ProxmoxClient(s, this.d.fetch, this.d.sleep);
    let vm: Vm | null = null;
    try {
      const vmid = await client.nextId();
      vm = { vmid, name: `vm-${vmid}`, idleSince: this.now(), ready: false };
      // one job per VM: it is sized for that job
      const { joinToken } = this.d.nodes.createNode({ name: vm.name, maxRunners: 1, labels: [] });
      this.vms.set(vm.name, vm);
      this.d.log(`[ghaar] proxmox: creating ${vm.name} (${Math.ceil(cpu)} CPU / ${Math.ceil(memMb)} MB)`);
      await client.create(vmid, vm.name, cpu, memMb);
      await client.exec(vmid, ["sh", "-c", agentJoinCommand(this.d.agentImage, s.proxmoxJoinUrl, joinToken, this.d.agentTlsFingerprint)]);
      vm.ready = true;
      vm.idleSince = this.now();
      this.d.log(`[ghaar] proxmox: ${vm.name} started and is joining`);
    } catch (e) {
      this.d.log(`[ghaar] error: proxmox: ${(e as Error).message}`);
      if (vm) await this.remove(vm);
    }
  }

  /** Destroys VMs that ran nothing for the idle timeout (called every minute). */
  async reapIdle(): Promise<void> {
    const idleMs = this.d.settings().proxmoxIdleMinutes * 60_000;
    for (const vm of [...this.vms.values()].filter((v) => v.ready)) {
      if (this.d.busy(vm.name)) vm.idleSince = this.now();
      else if (this.now() - vm.idleSince >= idleMs) {
        this.d.log(`[ghaar] proxmox: ${vm.name} idle for ${this.d.settings().proxmoxIdleMinutes} min, destroying it`);
        await this.remove(vm);
      }
    }
  }

  private async remove(vm: Vm): Promise<void> {
    this.vms.delete(vm.name);
    this.d.nodes.deleteNodeByName(vm.name);
    try {
      await new ProxmoxClient(this.d.settings(), this.d.fetch, this.d.sleep).destroy(vm.vmid);
    } catch (e) {
      this.d.log(`[ghaar] error: proxmox: couldn't destroy VM ${vm.vmid}: ${(e as Error).message}`);
    }
  }
}
