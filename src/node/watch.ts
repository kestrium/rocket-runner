// `rocket-runner watch`: looks at the local runner once, says nothing when all is well, and announces each problem
// once per cooldown. Made to be run by cron, launchd or Task Scheduler.
import { readFileSync, renameSync, statfsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, loadSecrets } from "../runner/config.ts";
import type { Config } from "../runner/config.ts";
import { askRunning } from "../runner/control.ts";
import { evaluateWatch, undelivered } from "../runner/watch.ts";
import type { Problem, Thresholds, WatchJob, WatchState } from "../runner/watch.ts";
import type { HostStatus } from "../contract.ts";
import { errorText, isObject } from "../util.ts";

const TIMEOUT_MS = 10_000;

export interface WatchOptions {
  home: string;
  out(line: string): void;
  json?: boolean;
  dryRun?: boolean;
  thresholds?: Partial<{ [K in keyof Thresholds]: number | undefined }>;
  now?: number;
}

interface Probe {
  reachable: boolean;
  healthError?: string;
  host?: HostStatus;
  jobs: WatchJob[] | null;
}

/** The jobs as last saved, for when the runner cannot be asked. */
function savedJobs(home: string): WatchJob[] | null {
  try {
    const stored = JSON.parse(readFileSync(join(home, "state", "jobs.json"), "utf8")) as (Omit<WatchJob, "holds"> & { held?: WatchJob["holds"] })[];
    return stored.map((j) => ({ ...j, holds: j.held ?? [] }));
  } catch {
    return null;
  }
}

async function probe(cfg: Config): Promise<Probe> {
  let status: { host?: HostStatus; jobs?: WatchJob[] } | null;
  try {
    status = (await askRunning(cfg.home, "status", {}, TIMEOUT_MS)) as typeof status;
  } catch (e) {
    return { reachable: false, healthError: errorText(e), jobs: savedJobs(cfg.home) };
  }
  if (!status) return { reachable: false, healthError: "no process answered", jobs: savedJobs(cfg.home) };
  const found = { ...(status.host ? { host: status.host } : {}), jobs: status.jobs ?? savedJobs(cfg.home) };
  // Behind a relay there is no local MCP server to check.
  if (cfg.relay || !cfg.port) return { reachable: true, ...found };
  const problem = await fetch(`http://127.0.0.1:${cfg.port}/healthz`, { signal: AbortSignal.timeout(TIMEOUT_MS) }).then(
    (r) => (r.ok ? "" : `/healthz answered ${r.status}`),
    (e) => `/healthz failed: ${errorText(e)}`,
  );
  return problem ? { reachable: false, healthError: problem, ...found } : { reachable: true, ...found };
}

function freeDiskGb(dir: string): number | null {
  try {
    const s = statfsSync(dir);
    return (s.bavail * s.bsize) / 1e9;
  } catch {
    return null;
  }
}

function loadState(file: string): WatchState | undefined {
  try {
    const s: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!isObject(s) || !isObject(s.alerted)) return undefined;
    return { alerted: s.alerted as WatchState["alerted"], ...(typeof s.seenUntil === "string" ? { seenUntil: s.seenUntil } : {}) };
  } catch {
    return undefined;
  }
}

/** Null when delivered, otherwise what went wrong. */
async function send(url: string, key: string | undefined, problems: Problem[]): Promise<string | null> {
  const body = JSON.stringify({ event: "watch", text: `Rocket Runner: ${problems.map((p) => p.message).join("; ")}`, problems });
  try {
    const r = await fetch(url, {
      method: "POST", body, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    });
    return r.ok ? null : `status ${r.status}`;
  } catch (e) {
    return errorText(e);
  }
}

/** Returns the exit code: 0 when healthy, 1 when there are problems. */
export async function watch(o: WatchOptions): Promise<number> {
  const cfg = loadConfig(o.home);
  const file = join(o.home, "watch-state.json");
  const found = await probe(cfg);
  const state = loadState(file);
  const r = evaluateWatch({ ...found, freeDiskGb: freeDiskGb(o.home), now: o.now ?? Date.now(), state, thresholds: o.thresholds });

  let notified = false;
  let notifyError: string | null = null;
  if (!o.dryRun && cfg.notify && r.notifyProblems.length) {
    notifyError = await send(cfg.notify.url, loadSecrets(o.home).NOTIFY_KEY, r.notifyProblems);
    notified = notifyError === null;
  }
  // A dry run leaves no trace, and an alert that did not arrive is tried again next time.
  if (!o.dryRun) {
    writeFileSync(`${file}.tmp`, JSON.stringify(notifyError ? undelivered(r, state) : r.nextState), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  }

  if (o.json) {
    o.out(JSON.stringify({ ok: r.ok, problems: r.problems, notifyProblems: r.notifyProblems, notified, dryRun: o.dryRun === true, ...(notifyError ? { notifyError } : {}) }));
  } else if (!r.ok) {
    for (const p of r.problems) o.out(`! ${p.message}`);
    if (notifyError) o.out(`notification not delivered: ${notifyError}`);
    if (o.dryRun) o.out(`dry run: ${r.notifyProblems.length} of ${r.problems.length} would be announced`);
  }
  return r.ok ? 0 : 1;
}
