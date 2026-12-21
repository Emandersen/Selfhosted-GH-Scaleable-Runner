/**
 * Config as code (#49): export profiles, targets and editable settings as YAML, and import them back.
 * Everything is referenced by name (profiles, credentials), so a file moves between installs. Secrets are never
 * exported: credentials must already exist by name, and secret settings are left alone.
 * Import is all-or-nothing and never deletes; a dry run reports what would change.
 */
import type { ProfileInput, Store, TargetInput } from "./db.ts";
import { SETTINGS } from "./settings-schema.ts";
import type { Profile, Target } from "./types.ts";

export const CONFIG_VERSION = 1;

export interface Change {
  kind: "setting" | "profile" | "target";
  name: string;
  action: "create" | "update";
}

export interface ConfigParsers {
  /** The API's validation for profiles and targets (throws HttpError 400). */
  profile(b: Record<string, unknown>): ProfileInput;
  target(b: Record<string, unknown>): TargetInput;
}

export class ConfigError extends Error {
  constructor(m: string) {
    super(m);
  }
}

const EXPORTED_SETTINGS = SETTINGS.filter((s) => s.editable && s.type !== "secret").map((s) => s.key);

function exportProfile(p: Profile) {
  return {
    name: p.name,
    image: p.image,
    entrypoint: p.entrypoint,
    extraFlags: p.extraFlags,
    labels: p.labels,
    autoCommitCache: p.autoCommitCache,
    minStandby: p.minStandby,
    maxJobMinutes: p.maxJobMinutes,
    limits: p.limits,
    isolated: p.isolated,
    nodeLabels: p.nodeLabels,
    debugMinutes: p.debugMinutes,
    sizeCaps: p.sizeCaps,
    egressAudit: p.egressAudit,
  };
}

function exportTarget(store: Store, t: Target) {
  const creds = store.listCredentials();
  return {
    kind: t.kind,
    name: t.name,
    profile: store.getProfile(t.profileId)?.name ?? null,
    credential: creds.find((c) => c.id === t.credentialId)?.name ?? null,
    maxConcurrency: t.maxConcurrency,
    minWarm: t.minWarm,
    enabled: t.enabled,
    forkPolicy: t.forkPolicy,
    forkProfile: t.forkProfileId === null ? null : (store.getProfile(t.forkProfileId)?.name ?? null),
    labelAliases: t.labelAliases,
    acceptUnlabelled: t.acceptUnlabelled,
    priorityBranches: t.priorityBranches,
    dailyMinutes: t.dailyMinutes,
    preferNodes: t.preferNodes,
    avoidNodes: t.avoidNodes,
  };
}

export function exportConfig(store: Store) {
  const s = store.getSettings() as unknown as Record<string, unknown>;
  return {
    version: CONFIG_VERSION,
    settings: Object.fromEntries(EXPORTED_SETTINGS.map((k) => [k, s[k]])),
    profiles: store.listProfiles().map(exportProfile),
    targets: store.listTargets().map((t) => exportTarget(store, t)),
  };
}

const ROLLBACK = new Error("dry run");
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function list(doc: Record<string, unknown>, key: string): Record<string, unknown>[] {
  const v = doc[key] ?? [];
  if (!Array.isArray(v) || !v.every(isObject)) throw new ConfigError(`${key} must be a list of objects`);
  return v;
}

/** Applies a config document (or, with dryRun, only reports what would change). */
export function importConfig(store: Store, doc: unknown, parsers: ConfigParsers, dryRun: boolean): Change[] {
  if (!isObject(doc)) throw new ConfigError("config must be a YAML/JSON object");
  if (doc.version !== CONFIG_VERSION) throw new ConfigError(`unsupported config version ${String(doc.version)} (expected ${CONFIG_VERSION})`);
  const settings = doc.settings ?? {};
  if (!isObject(settings)) throw new ConfigError("settings must be an object");
  const unknown = Object.keys(settings).filter((k) => !EXPORTED_SETTINGS.includes(k));
  if (unknown.length) throw new ConfigError(`unknown or secret settings: ${unknown.join(", ")}`);
  const profiles = list(doc, "profiles");
  const targets = list(doc, "targets");
  const changes: Change[] = [];

  const run = store.db.transaction(() => {
    const before = store.getSettings() as unknown as Record<string, unknown>;
    const after = store.updateSettings(settings) as unknown as Record<string, unknown>;
    for (const k of Object.keys(settings)) if (before[k] !== after[k]) changes.push({ kind: "setting", name: k, action: "update" });

    for (const b of profiles) {
      const input = parsers.profile(b);
      const existing = store.listProfiles().find((p) => p.name === input.name);
      const saved = existing ? store.updateProfile(existing.id, input)! : store.createProfile(input);
      if (!existing) changes.push({ kind: "profile", name: saved.name, action: "create" });
      else if (JSON.stringify(exportProfile(existing)) !== JSON.stringify(exportProfile(saved))) changes.push({ kind: "profile", name: saved.name, action: "update" });
    }

    const profileId = (name: unknown, what: string) => {
      const p = store.listProfiles().find((x) => x.name === name);
      if (!p) throw new ConfigError(`${what}: unknown profile "${String(name)}"`);
      return p.id;
    };
    for (const b of targets) {
      const what = `target ${String(b.name)}`;
      const credential = store.listCredentials().find((c) => c.name === b.credential);
      if (!credential) throw new ConfigError(`${what}: credential "${String(b.credential)}" does not exist here (secrets are not exported; add it first)`);
      const input = parsers.target({
        ...b,
        profileId: b.profile === undefined ? undefined : profileId(b.profile, what),
        forkProfileId: b.forkProfile === null || b.forkProfile === undefined ? undefined : profileId(b.forkProfile, what),
        credentialId: credential.id,
        token: undefined,
      });
      const existing = store.listTargets().find((t) => t.name === input.name);
      const old = existing && JSON.stringify(exportTarget(store, existing));
      const saved = existing ? store.updateTarget(existing.id, input)! : store.createTarget(input);
      if (!existing) changes.push({ kind: "target", name: saved.name, action: "create" });
      else if (old !== JSON.stringify(exportTarget(store, saved))) changes.push({ kind: "target", name: saved.name, action: "update" });
    }
    if (dryRun) throw ROLLBACK;
  });
  try {
    run();
  } catch (e) {
    if (e !== ROLLBACK) throw e;
  }
  return changes;
}
