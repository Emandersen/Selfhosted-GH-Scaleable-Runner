export interface Profile {
  id: number;
  name: string;
  /** Empty string inherits the default universal image. */
  image: string;
  entrypoint: string;
  extraFlags: string;
  labels: string[];
  autoCommitCache: boolean;
  minStandby: number;
  maxJobMinutes: number;
  isUniversal: boolean;
  /** Per-runner container limits; empty = unlimited. */
  limits: ResourceLimits;
}

export interface ResourceLimits {
  /** docker --cpus, e.g. "2" or "1.5" */
  cpus?: string;
  /** docker --memory (swap capped to the same value), e.g. "8g" */
  memory?: string;
  /** docker --pids-limit */
  pidsLimit?: number;
  /** docker --gpus, e.g. "all", "1" or "device=0,1" */
  gpus?: string;
  /** docker --shm-size, e.g. "1g" */
  shmSize?: string;
}

export type TargetKind = "org" | "repo";

export interface Target {
  id: number;
  kind: TargetKind;
  /** `org` or `owner/repo`. */
  name: string;
  profileId: number;
  credentialId: number | null;
  maxConcurrency: number;
  minWarm: number;
  enabled: boolean;
  /** Set when GitHub App sync disabled the target (e.g. access revoked); cleared on re-enable or user edit. */
  disabledReason: string | null;
}

export interface Credential {
  id: number;
  name: string;
  createdAt: number;
  /** `pat` = stored token; `app` = GitHub App installation. */
  kind: "pat" | "app";
}

export type JobStatus = "succeeded" | "failed" | "timeout" | "cancelled";

export interface JobRecord {
  id: number;
  target: string;
  jobName: string;
  profile: string;
  runner: string;
  startedAt: number;
  finishedAt: number;
  durationSec: number;
  status: JobStatus;
  exitCode: number;
  log: string;
}

export interface Settings {
  globalMaxRunners: number;
  pollInterval: number;
  cacheTtlDays: number;
  discordWebhook: string;
  ntfyUrl: string;
  webhookSecret: string;
}

export interface QueuedJob {
  id: number;
  runId: number;
  name: string;
  repo: string;
  labels: string[];
}

export const AUTOSCALE_LABEL = "self-hosted-autoscale";
