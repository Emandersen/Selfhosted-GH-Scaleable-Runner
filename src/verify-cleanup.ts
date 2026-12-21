/**
 * Post-job cleanup verification (#62): after a runner is removed, prove nothing of its job is left — sibling
 * containers, networks and volumes it created (labelled ghaar.parent=<runner> by the docker wrapper), its runner and
 * tmp directories — and remove whatever is. Separately, a cache commit is refused when the container's diff holds
 * credential-looking files.
 */

export interface CleanupOps {
  /** Resources still labelled ghaar.parent=<runner>. */
  leftovers(runner: string): Promise<{ containers: string[]; networks: string[]; volumes: string[] }>;
  remove(kind: "containers" | "networks" | "volumes", names: string[]): Promise<void>;
  /** The runner's own directories that still exist on disk. */
  dirsLeft(runner: string): string[];
  wipe(runner: string): Promise<void>;
}

export interface CleanupResult {
  ok: boolean;
  /** What was found (and removed), by kind. */
  leftover: { containers: number; networks: number; volumes: number; dirs: number };
  /** Errors while force-cleaning (the leftover may still be there). */
  errors: string[];
}

export async function verifyCleanup(runner: string, ops: CleanupOps): Promise<CleanupResult> {
  const left = await ops.leftovers(runner);
  const dirs = ops.dirsLeft(runner);
  const errors: string[] = [];
  const attempt = async (what: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (e) {
      errors.push(`${what}: ${(e as Error).message}`);
    }
  };
  // containers first: networks and volumes in use can't be removed
  for (const kind of ["containers", "networks", "volumes"] as const) if (left[kind].length) await attempt(kind, () => ops.remove(kind, left[kind]));
  if (dirs.length) await attempt("dirs", () => ops.wipe(runner));
  const leftover = { containers: left.containers.length, networks: left.networks.length, volumes: left.volumes.length, dirs: dirs.length };
  return { ok: Object.values(leftover).every((n) => n === 0), leftover, errors };
}

/** Paths in a container diff that look like credentials: never bake these into a reusable cache image. */
const CREDENTIAL = [
  /\/\.jit$/,
  /\/\.credentials(_rsaparams)?$/,
  /\/\.runner$/,
  /\/\.docker\/config\.json$/,
  /\/\.git-credentials$/,
  /\/\.npmrc$/,
  /\/\.netrc$/,
  /\/\.pypirc$/,
  /\/\.ssh\/id_[a-z0-9]+$/,
  /\/\.aws\/credentials$/,
  /\/\.kube\/config$/,
  /\/\.config\/gh\/hosts\.yml$/,
];

/** `docker diff` lines ("A /path", "C /path") → credential-looking paths that were added or changed. */
export function credentialFiles(diff: string): string[] {
  return diff
    .split("\n")
    .map((l) => /^[AC] (\/.*)$/.exec(l.trim())?.[1])
    .filter((p): p is string => !!p && CREDENTIAL.some((re) => re.test(p)));
}
