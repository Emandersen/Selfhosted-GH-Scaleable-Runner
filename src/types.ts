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
  /** No docker socket, no docker wrapper, no shared host caches: for untrusted code (fork PRs). */
  isolated: boolean;
  /** Labels a node must carry to host this profile's runners, e.g. ["gpu"] (#16). */
  nodeLabels: string[];
  /** Keep a failed job's container this many minutes for a debug shell; 0 = off (#20). */
  debugMinutes: number;
  /** Log the domains this profile's jobs look up (egress audit, #61); never blocks. */
  egressAudit: boolean;
  /** Most a sized job may ask for on this profile (#53); unset = the machine's size. */
  sizeCaps: { cpus?: number; memoryGb?: number };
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
  /** What to do with jobs from pull requests opened from forks. */
  forkPolicy: ForkPolicy;
  /** Profile used when forkPolicy is "profile" (should be an isolated one). */
  forkProfileId: number | null;
  /** Extra labels this target's runners advertise (e.g. "gpu", or "ubuntu-latest" to take hosted-style jobs). */
  labelAliases: string[];
  /** Also run jobs that don't request self-hosted-autoscale, if all their labels are offered. */
  acceptUnlabelled: boolean;
  /** Branch globs (`*` = anything) whose non-PR jobs go first when capacity is tight. */
  priorityBranches: string[];
  /** Runner-minutes per UTC day (finished jobs); 0 = unlimited. Over quota, jobs stay queued (#36). */
  dailyMinutes: number;
  /** Node names ("local" = the controller) to prefer while they have room (#16). */
  preferNodes: string[];
  /** Node names this target's runners must never use (#16). */
  avoidNodes: string[];
}

/** block: never run fork PR jobs (default) · allow: run like any job · profile: run on forkProfileId */
export type ForkPolicy = "block" | "allow" | "profile";

export interface Credential {
  id: number;
  name: string;
  createdAt: number;
  /** `pat` = stored token; `app` = GitHub App installation. */
  kind: "pat" | "app";
}

/** infra: the runner died (OOM, signal) while running the job — retried automatically, not a test failure. */
export type JobStatus = "succeeded" | "failed" | "timeout" | "cancelled" | "infra";

import type { JobResources } from "./estimate.ts";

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
  /** Post-job cleanup verification (#62); null when not checked (remote node, debug-kept). */
  cleanup?: JobCleanup | null;
  /** Measured peaks and the estimate the runner got (#92). */
  resources?: JobResources | null;
  /** Seconds spent queued → dispatched → container up → runner listening → job running (#86). */
  phases?: StartPhases | null;
}

export interface StartPhases {
  queue: number | null;
  container: number | null;
  boot: number | null;
  assign: number | null;
}

export interface JobCleanup {
  ok?: boolean;
  leftover?: { containers: number; networks: number; volumes: number; dirs: number };
  errors?: string[];
  commitRefused?: string[];
}

export interface Settings {
  globalMaxRunners: number;
  pollInterval: number;
  cacheTtlDays: number;
  discordWebhook: string;
  ntfyUrl: string;
  slackWebhook: string;
  /** e.g. "p95 < 60s over 15m"; blank = off (#55). */
  queueWaitSlo: string;
  /** Electricity-price aware scheduling (#57): bidding zone (blank = off), limit, max delay, ENTSO-E token. */
  /** Disk-pressure guard (#60): % free thresholds. */
  diskLowPct: number;
  diskHighPct: number;
  diskCriticalPct: number;
  diskPruneBuildCache: boolean;
  /** Alert when an audited repo looks up a domain it never did before (#61). */
  egressAlertNew: boolean;
  /** Alert when a workflow risk scan finds something new (#63). */
  scanAlertNew: boolean;
  /** Alert when a credential has less than this % of its GitHub API quota left (#68). */
  rateAlertPct: number;
  webhookSecret: string;
  /** GitHub App sync adds newly accessible repos as targets automatically (otherwise the user picks). */
  autoAddNewRepos: boolean;
  /** /badge.svg is public (otherwise it needs a session or ?token=METRICS_TOKEN). */
  publicBadge: boolean;
  /** `cpu-<n>` / `mem-<n>g` job labels size that job's runner (#53); off = ordinary labels. */
  sizedLabels: boolean;
  /** `;`-separated UTC windows, e.g. "Sun 03:00-05:00" (#37). */
  maintenanceWindows: string;
  maintenanceLeadMinutes: number;
  /** USD per GitHub-hosted runner minute, for the usage report (#43). */
  hostedPricePerMinute: string;
  /** UTC HH:MM for the daily image pre-pull; blank = off (#35). */
  prepullAt: string;
  /** Origin runners use to reach the LAN actions/cache server; blank = GitHub's cache (#21). */
  localCacheUrl: string;
  localCacheMaxGb: number;
  /** Sign in with GitHub: `who=role` rules (#24). */
  githubRoleMap: string;
  /** Notification routing (#88): "error = discord, ntfy; acme/* warning = slack"; quiet hours "22:00-07:00" UTC. */
  alertRoutes: string;
  alertQuietHours: string;
  /** Elastic Proxmox VM nodes (#91); proxmoxMaxVms 0 = off. */
  proxmoxUrl: string;
  proxmoxTokenId: string;
  proxmoxSecret: string;
  proxmoxNode: string;
  proxmoxTemplate: number;
  proxmoxMaxVms: number;
  proxmoxIdleMinutes: number;
  proxmoxJoinUrl: string;
}

export interface QueuedJob {
  id: number;
  runId: number;
  name: string;
  repo: string;
  labels: string[];
  /** Run comes from a pull request whose head is a fork (untrusted code). */
  fork?: boolean;
  /** When GitHub queued the job (ms), for queue-wait metrics. */
  createdAt?: number;
  /** Branch the run is for (head branch for PRs). */
  branch?: string;
  /** Event that triggered the run (REST listing only; webhook payloads omit it). */
  event?: string;
}

export const DEFAULT_PRIORITY_BRANCHES = ["main", "master", "release/*"];

export const AUTOSCALE_LABEL = "self-hosted-autoscale";
