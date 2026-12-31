// Jobs on disk: jobs.json, and one event log per job. Saving never throws and never runs per output line. Another
// program holding a file open, or a full disk, delays a save; it must not take running jobs down.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Hold, JobEvent, JobView } from "../contract.ts";
import { JOBS_MAX } from "../contract.ts";
import { cap, errorText } from "../util.ts";

export interface Approval {
  action: string;
  /** Hash of the exact call the owner saw. Absent when the owner approved the action in advance. */
  command?: string;
  /** Where that call acts, and the state of the files there when the job was told to go ahead. Other files need another look. */
  dir?: string;
  state?: string;
  /** The tool call it belongs to: one line can hold several actions. */
  call?: string;
  until: number;
  by: string;
}

/** A held action with what the runner needs to recognise it. */
export type StoredHold = Hold & { command: string; call: string; dir: string };

/** A job as stored: what callers see, plus what the runner needs. */
export interface Job extends Omit<JobView, "approvals" | "holds" | "pendingMessages"> {
  prompt: string;
  /** Folder the job runs in. Empty until its worktree is made. */
  cwd: string;
  wantsWorktree: boolean;
  worktree?: string;
  /** Commit the job started from, for its diff. */
  base?: string;
  session?: string;
  queue: string[];
  /** Texts the current turn was given, and whether the agent showed that it read them. They go back in the queue if not. */
  taken?: string[];
  delivered?: boolean;
  /** The agent's process, so that one left behind by a crash can be ended. */
  agentProcess?: { pid: number; at: number };
  queuedAt: number;
  grants: Approval[];
  held: StoredHold[];
  /** Hashes of commands the owner denied. */
  denied: string[];
  waits: number;
  /** Times the runner stopped during this job, and times its agent went silent, since the last finished turn. */
  restarts: number;
  stalls: number;
  /** What the parent job has been told about this child. */
  told?: "held" | "ended";
}

export const OPEN = new Set(["queued", "running", "waiting", "needs_approval"]);
const SAVE_MS = 1000;
const KEEP_MAX = 500;

export class Store {
  readonly jobs = new Map<string, Job>();
  private readonly dir: string;
  private readonly log: (line: string) => void;
  private timer: NodeJS.Timeout | undefined;
  private failing = false;

  constructor(dir: string, log: (line: string) => void) {
    this.dir = dir;
    this.log = log;
    mkdirSync(join(dir, "events"), { recursive: true });
  }

  private get file(): string {
    return join(this.dir, "jobs.json");
  }

  load(): void {
    if (!existsSync(this.file)) return;
    const text = readFileSync(this.file, "utf8"); // an unreadable file stops the start: running on would overwrite it
    try {
      for (const j of JSON.parse(text) as Job[]) this.jobs.set(j.id, j);
    } catch {
      const aside = `${this.file}.damaged-${Date.now()}`;
      renameSync(this.file, aside);
      this.log(`jobs.json could not be read; kept as ${aside}`);
    }
  }

  /** Saves soon, together with whatever else changes until then. */
  touch(): void {
    this.timer ??= setTimeout(() => this.save(), SAVE_MS);
  }

  save(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.prune();
    try {
      writeFileSync(`${this.file}.tmp`, JSON.stringify([...this.jobs.values()]), { mode: 0o600 });
      renameSync(`${this.file}.tmp`, this.file);
      this.failing = false;
    } catch (e) {
      if (!this.failing) this.log(`jobs not saved yet, trying again: ${errorText(e)}`);
      this.failing = true;
      this.timer = setTimeout(() => this.save(), 5 * SAVE_MS);
      this.timer.unref();
    }
  }

  /** The oldest finished jobs without a worktree are forgotten past KEEP_MAX. */
  private prune(): void {
    if (this.jobs.size <= KEEP_MAX) return;
    const old = [...this.jobs.values()].filter((j) => !OPEN.has(j.state) && !j.worktree).sort((a, b) => (a.updatedAt < b.updatedAt ? -1 : 1));
    for (const j of old.slice(0, this.jobs.size - KEEP_MAX)) {
      this.jobs.delete(j.id);
      rmSync(join(this.dir, "events", `${j.id}.jsonl`), { force: true });
    }
  }

  /** What the connector should know about: every open job, then the newest others. */
  reported(): Job[] {
    const all = [...this.jobs.values()].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
    return [...all.filter((j) => OPEN.has(j.state)), ...all.filter((j) => !OPEN.has(j.state))].slice(0, JOBS_MAX);
  }

  append(id: string, e: JobEvent): void {
    try {
      appendFileSync(join(this.dir, "events", `${id}.jsonl`), JSON.stringify(e) + "\n", { mode: 0o600 });
    } catch (err) {
      this.log(`event of ${id} not written: ${errorText(err)}`);
    }
  }

  events(id: string, last: number): JobEvent[] {
    const file = join(this.dir, "events", `${id}.jsonl`);
    if (!existsSync(file)) return [];
    const out: JobEvent[] = [];
    for (const line of readFileSync(file, "utf8").split("\n").slice(-last - 1)) {
      try {
        if (line) out.push(JSON.parse(line) as JobEvent);
      } catch {
        // a line cut off by a crash
      }
    }
    return out.slice(-last);
  }
}

export function toView(j: Job, liveMinutes: number, now: number): JobView {
  const { prompt: _p, cwd: _c, wantsWorktree: _w, worktree: _t, base: _b, session: _s, queue, queuedAt: _q, grants, held, denied: _d, waits: _x, restarts: _r, stalls: _l, told: _o, taken: _n, delivered: _v, agentProcess: _a, ...view } = j;
  return {
    ...view,
    activeMinutes: Math.round((j.activeMinutes + liveMinutes) * 10) / 10,
    pendingMessages: queue.length - (j.turns === 0 && queue.length ? 1 : 0),
    approvals: [...new Set(grants.filter((g) => g.until > now).map((g) => g.action))],
    holds: held.map(({ id, action, detail, at }) => ({ id, action, detail, at })),
    ...(j.result ? { result: cap(j.result, 8000) } : {}),
  };
}
