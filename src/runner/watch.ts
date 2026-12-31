// Problem-only health checks. Pure and deterministic: everything comes in as arguments, including the clock, so the
// same input always gives the same answer. src/node/watch.ts does the reading, writing and calling.
import type { Hold, HostStatus, JobState } from "../contract.ts";

export interface WatchJob {
  id: string;
  title: string;
  repo: string;
  state: JobState;
  updatedAt: string;
  /** When it last joined the queue. Only jobs.json has this; otherwise updatedAt stands in. */
  queuedAt?: number;
  holds: Pick<Hold, "id" | "action" | "at">[];
}

export interface Thresholds {
  minDiskGb: number;
  holdMinutes: number;
  stallMinutes: number;
  cooldownMinutes: number;
}

export const DEFAULT_THRESHOLDS: Thresholds = { minDiskGb: 20, holdMinutes: 60, stallMinutes: 5, cooldownMinutes: 60 };

export interface Problem {
  /** Stands for this one problem, for cooldown and clearing. */
  key: string;
  kind: "unreachable" | "stalled-queue" | "low-disk" | "held" | "failed";
  message: string;
}

export interface WatchState {
  /** Problem key to the time (ms) it was last announced. */
  alerted: Record<string, number>;
  /** The newest `updatedAt` of any job seen so far; a failure after it is new. Absent before the first check that could read jobs. */
  seenUntil?: string;
}

export interface WatchInput {
  reachable: boolean;
  healthError?: string | undefined;
  host?: HostStatus | undefined;
  /** Null when the jobs could not be read at all. */
  jobs: WatchJob[] | null;
  /** Null when it could not be measured. */
  freeDiskGb: number | null;
  now: number;
  state?: WatchState | undefined;
  thresholds?: Partial<{ [K in keyof Thresholds]: number | undefined }> | undefined;
}

export interface WatchResult {
  ok: boolean;
  problems: Problem[];
  /** The ones to announce now: new, or past their cooldown. */
  notifyProblems: Problem[];
  nextState: WatchState;
}

const minutesSince = (now: number, at: number) => Math.floor((now - at) / 60_000);

export function evaluateWatch(input: WatchInput): WatchResult {
  const { reachable, jobs, freeDiskGb, now } = input;
  const given = Object.fromEntries(Object.entries(input.thresholds ?? {}).filter(([, v]) => v !== undefined));
  const t: Thresholds = { ...DEFAULT_THRESHOLDS, ...given };
  const before = input.state ?? { alerted: {} };
  const problems: Problem[] = [];
  const add = (kind: Problem["kind"], key: string, message: string) => problems.push({ kind, key, message });

  if (!reachable) add("unreachable", "unreachable", `the runner does not answer${input.healthError ? `: ${input.healthError}` : ""}`);

  // A paused queue is the owner's choice, and a runner that is down is already reported.
  const paused = input.host?.alerts.some((a) => a.startsWith("paused")) ?? false;
  if (reachable && !paused && jobs && !jobs.some((j) => j.state === "running")) {
    const waits = jobs.filter((j) => j.state === "queued").map((j) => now - (j.queuedAt ?? Date.parse(j.updatedAt)));
    const stuck = waits.filter((ms) => ms > t.stallMinutes * 60_000);
    if (stuck.length) add("stalled-queue", "stalled-queue", `${stuck.length} queued job(s) and none running; the oldest has waited ${Math.floor(Math.max(...stuck) / 60_000)} minutes`);
  }

  if (freeDiskGb !== null && freeDiskGb < t.minDiskGb) add("low-disk", "low-disk", `only ${freeDiskGb.toFixed(1)} GB of disk is free (limit ${t.minDiskGb} GB)`);

  for (const j of jobs ?? []) {
    for (const h of j.holds) {
      const at = Date.parse(h.at);
      if (now - at > t.holdMinutes * 60_000) add("held", `held:${j.id}:${h.id}`, `job ${j.id} in ${j.repo} has waited ${minutesSince(now, at)} minutes for approval of ${h.action}`);
    }
  }

  // The first check only takes note of old failures, so that installing the watcher does not replay history.
  // A time rather than a list of jobs: the runner reports its newest jobs only, and jobs.json holds older ones too.
  const { seenUntil } = before;
  if (seenUntil !== undefined) {
    for (const j of jobs ?? []) {
      if (j.state === "failed" && j.updatedAt > seenUntil) add("failed", `failed:${j.id}@${j.updatedAt}`, `job ${j.id} "${j.title}" in ${j.repo} failed`);
    }
  }

  const alerted: Record<string, number> = {};
  const notifyProblems: Problem[] = [];
  for (const p of problems) {
    const last = before.alerted[p.key];
    const due = last === undefined || now - last >= t.cooldownMinutes * 60_000;
    if (due) notifyProblems.push(p);
    alerted[p.key] = due ? now : last;
  }
  // A problem that is gone drops out of `alerted`, so it is announced again if it comes back. Without jobs there is no
  // telling whether a held action is gone, so it is kept.
  if (!jobs) for (const [k, at] of Object.entries(before.alerted)) if (k.startsWith("held:") || k === "stalled-queue") alerted[k] ??= at;
  const seenNow = jobs ? jobs.reduce((max, j) => (j.updatedAt > max ? j.updatedAt : max), seenUntil ?? "") : seenUntil;

  return { ok: problems.length === 0, problems, notifyProblems, nextState: { alerted, ...(seenNow !== undefined ? { seenUntil: seenNow } : {}) } };
}

/** The state to keep when the announcement did not arrive: everything in it is due again at the next check. */
export function undelivered(r: WatchResult, before: WatchState | undefined): WatchState {
  const due = new Set(r.notifyProblems.map((p) => p.key));
  const seenUntil = before?.seenUntil ?? r.nextState.seenUntil;
  return { alerted: Object.fromEntries(Object.entries(r.nextState.alerted).filter(([k]) => !due.has(k))), ...(seenUntil !== undefined ? { seenUntil } : {}) };
}
