/**
 * Capability-aware placement (#16): which node a new runner goes to, or why none can take it.
 * Pure: the orchestrator passes a snapshot of its hosts and keeps the round-robin cursor.
 */

export interface NodeView {
  /** Host id ("local" or the node name). */
  id: string;
  labels: string[];
  online: boolean;
  /** Runners (active + standby) on it now. */
  used: number;
  max: number;
  /** Machine size, when known; a sized job (#53) only goes where it fits. */
  cpus?: number;
  memBytes?: number;
}

export interface PlacementRequest {
  /** Whether a runner on a node with these labels offers everything the job asks for (job + profile labels). */
  fits: (nodeLabels: string[]) => boolean;
  /** Labels the node itself must carry (profile.nodeLabels), e.g. ["gpu"]. */
  requiredNodeLabels?: string[];
  /** Node ids to prefer when they have room (target affinity). */
  prefer?: string[];
  /** Node ids never to use (target anti-affinity). */
  avoid?: string[];
  /** A sized runner's request (#53): nodes smaller than this can't take it. */
  need?: { cpus: number; memBytes: number };
}

export type Placement = { node: NodeView } | { node: null; reason: string };

const lower = (xs: string[] | undefined) => (xs ?? []).map((x) => x.toLowerCase());

/** Node labels lack something the request needs (capability, not capacity). */
function capable(n: NodeView, req: PlacementRequest): boolean {
  const have = new Set(lower(n.labels));
  const big = !req.need || ((n.cpus ?? Infinity) >= req.need.cpus && (n.memBytes ?? Infinity) >= req.need.memBytes);
  return big && lower(req.requiredNodeLabels).every((l) => have.has(l)) && req.fits(n.labels) && !lower(req.avoid).includes(n.id.toLowerCase());
}

/**
 * Filters by capability and free slots, then scores: preferred nodes first, then the larger share of free slots.
 * Ties rotate with `cursor` so equal nodes share the load evenly.
 */
export function schedule(nodes: NodeView[], req: PlacementRequest, cursor = 0): Placement {
  const fit = nodes.filter((n) => n.online && n.used < n.max && capable(n, req));
  if (!fit.length) return { node: null, reason: explain(nodes, req) };
  const prefer = lower(req.prefer);
  const score = (n: NodeView) => (prefer.includes(n.id.toLowerCase()) ? 1 : 0) + (n.max - n.used) / n.max / 2;
  const best = Math.max(...fit.map(score));
  const tied = fit.filter((n) => score(n) === best);
  return { node: tied[cursor % tied.length]! };
}

/** A one-line reason a job can't be placed, for the UI ("why is my job waiting"). */
export function explain(nodes: NodeView[], req: PlacementRequest): string {
  const need = lower(req.requiredNodeLabels);
  const capableNodes = nodes.filter((n) => capable(n, req));
  if (!capableNodes.length) {
    const what = need.length ? `has ${need.join(" + ")}` : req.need ? `is big enough for ${req.need.cpus || "any"} CPUs / ${Math.round(req.need.memBytes / 1024 ** 3) || "any"} GB` : "offers the job's labels";
    return `no node ${what}${req.avoid?.length ? ` (avoiding ${req.avoid.join(", ")})` : ""}`;
  }
  const online = capableNodes.filter((n) => n.online);
  if (!online.length) return `every matching node is offline (${capableNodes.map((n) => n.id).join(", ")})`;
  return `all ${online.length} matching node${online.length === 1 ? " is" : "s are"} full`;
}
