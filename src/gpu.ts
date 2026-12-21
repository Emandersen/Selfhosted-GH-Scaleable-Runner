/**
 * GPU inventory for nodes (#72): nvidia-smi or rocm-smi when installed, otherwise the kernel's DRM devices in sysfs
 * (works in a plain container: /sys is the host's). Detected once at start; nodes with a GPU get `gpu` + `gpu-<vendor>`
 * labels unless opted out.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Exec } from "./exec.ts";

export interface Gpu {
  vendor: "nvidia" | "amd" | "intel" | "other";
  name: string;
  memBytes?: number;
}

const VENDOR: Record<string, Gpu["vendor"]> = { "0x10de": "nvidia", "0x1002": "amd", "0x8086": "intel" };

export async function detectGpus(exec: Exec, sysDrm = "/sys/class/drm"): Promise<Gpu[]> {
  const nv = await exec.run(["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader,nounits"]).catch(() => null);
  if (nv?.code === 0 && nv.stdout.trim()) {
    return nv.stdout
      .trim()
      .split("\n")
      .map((l) => {
        const [name, mib] = l.split(",").map((s) => s.trim());
        return { vendor: "nvidia" as const, name: name!, ...(Number(mib) ? { memBytes: Number(mib) * 1024 ** 2 } : {}) };
      });
  }
  const rocm = await exec.run(["rocm-smi", "--showproductname", "--csv"]).catch(() => null);
  if (rocm?.code === 0) {
    const names = rocm.stdout.split("\n").slice(1).map((l) => l.split(",")[2]?.trim()).filter((n): n is string => !!n);
    if (names.length) return names.map((name) => ({ vendor: "amd" as const, name }));
  }
  return sysfsGpus(sysDrm);
}

/** cardN devices with a PCI vendor id; display-only Intel iGPUs included (vendor "intel"). */
export function sysfsGpus(sysDrm: string): Gpu[] {
  if (!existsSync(sysDrm)) return [];
  const out: Gpu[] = [];
  for (const card of readdirSync(sysDrm).filter((n) => /^card\d+$/.test(n)).sort()) {
    const dev = join(sysDrm, card, "device");
    const read = (f: string) => (existsSync(join(dev, f)) ? readFileSync(join(dev, f), "utf8").trim() : "");
    const vendorId = read("vendor");
    if (!vendorId) continue;
    const vendor = VENDOR[vendorId] ?? "other";
    const vram = Number(read("mem_info_vram_total")); // amdgpu exposes this
    out.push({ vendor, name: read("product_name") || `${vendor.toUpperCase()} GPU ${read("device") || vendorId}`, ...(vram ? { memBytes: vram } : {}) });
  }
  return out;
}

/** Labels a node gets from its GPUs (compute vendors only: an Intel display chip doesn't make a "gpu" node). */
export function gpuLabels(gpus: Gpu[] | undefined): string[] {
  const vendors = [...new Set((gpus ?? []).map((g) => g.vendor).filter((v) => v === "nvidia" || v === "amd"))];
  return vendors.length ? ["gpu", ...vendors.map((v) => `gpu-${v}`)] : [];
}
