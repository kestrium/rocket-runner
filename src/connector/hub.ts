// The meeting point between MCP callers and runners. Callers put requests in and wait for the reply; each runner
// long-polls for its own. What runners push (jobs, events, host status) is kept, so questions about jobs are answered
// even while the computer sleeps.
import { EVENTS_MAX, JOBS_MAX, JOB_ID_RE, POLL_MAX_S } from "../contract.ts";
import type { HostStatus, JobEvent, JobView, Operation, RunnerPush, RunnerReply, RunnerRequest } from "../contract.ts";
import { isObject, randomToken, serial } from "../util.ts";
import type { Docs } from "./docs.ts";

export const OFFLINE_MS = 45_000; // a healthy runner polls at least every 25 s
const REDELIVER_MS = 40_000; // a poll response can be lost; the runner drops repeats by request id
const EXPIRE_MS = 120_000;
export const REPLY_WAIT_MS = 20_000;

interface Queued {
  request: RunnerRequest;
  addedAt: number;
  sentAt: number;
}

interface NodeState {
  name: string;
  lastSeen: number;
  host?: HostStatus;
  jobs: JobView[];
}

type StoredNode = Omit<NodeState, "jobs"> & { jobs: string[] };

export type Outcome = { ok: true; data: unknown } | { ok: false; pending: boolean; error: string };

export interface NodeView {
  name: string;
  online: boolean;
  lastSeen: string | null;
  host?: HostStatus;
}

export function isJob(j: unknown): j is JobView {
  return (
    isObject(j) && typeof j.id === "string" && JOB_ID_RE.test(j.id) &&
    ["title", "repo", "state", "updatedAt"].every((k) => typeof j[k] === "string") && ["holds", "approvals", "checkpoints"].every((k) => Array.isArray(j[k]))
  );
}

export class Hub {
  private nodes = new Map<string, NodeState>();
  private events = new Map<string, JobEvent[]>();
  private readonly queues = new Map<string, Queued[]>();
  private readonly pollers = new Map<string, Set<() => void>>();
  private readonly replies = new Map<string, (r: RunnerReply) => void>();
  private readonly watchers = new Set<() => void>();
  private readonly docs: Docs;
  private readonly now: () => number;
  private readonly write = serial();

  constructor(docs: Docs, now: () => number) {
    this.docs = docs;
    this.now = now;
  }

  // Stored as one document for the computers with the ids of their jobs, and one per job and per job's events, so that
  // a change to one job writes only that job.

  async load(): Promise<void> {
    for (const { jobs: ids, ...n } of (await this.docs.get<StoredNode[]>("nodes")) ?? []) {
      const jobs = (await Promise.all(ids.map((id) => this.docs.get<JobView>(`jobs/${id}`)))).filter(isJob);
      this.nodes.set(n.name, { ...n, jobs });
    }
    for (const id of this.jobIds()) this.events.set(id, (await this.docs.get<JobEvent[]>(`events/${id}`)) ?? []);
  }

  private saveNodes(): Promise<void> {
    return this.write(() => this.docs.put("nodes", [...this.nodes.values()].map((n): StoredNode => ({ ...n, jobs: n.jobs.map((j) => j.id) }))));
  }

  private jobIds(): Set<string> {
    return new Set([...this.nodes.values()].flatMap((n) => n.jobs.map((j) => j.id)));
  }

  private node(name: string): NodeState {
    let n = this.nodes.get(name);
    if (!n) this.nodes.set(name, (n = { name, lastSeen: 0, jobs: [] }));
    return n;
  }

  // ---- runner side ----

  async poll(name: string, waitS: number, signal?: AbortSignal): Promise<RunnerRequest[]> {
    this.node(name).lastSeen = this.now();
    const ready = this.claim(name);
    const wait = Math.max(0, Math.min(POLL_MAX_S, Number.isFinite(waitS) ? waitS : 0));
    if (ready.length || wait === 0) return ready;
    await new Promise<void>((resolve) => {
      const set = this.pollers.get(name) ?? new Set();
      this.pollers.set(name, set);
      const done = () => {
        clearTimeout(timer);
        set.delete(done);
        resolve();
      };
      const timer = setTimeout(done, wait * 1000);
      set.add(done);
      signal?.addEventListener("abort", done, { once: true });
    });
    const node = this.nodes.get(name);
    if (!node) return []; // forgotten while it waited
    node.lastSeen = this.now();
    return signal?.aborted ? [] : this.claim(name);
  }

  private claim(name: string): RunnerRequest[] {
    const t = this.now();
    const queue = (this.queues.get(name) ?? []).filter((q) => t - q.addedAt < EXPIRE_MS);
    this.queues.set(name, queue);
    const due = queue.filter((q) => t - q.sentAt >= REDELIVER_MS);
    for (const q of due) q.sentAt = t;
    return due.map((q) => q.request);
  }

  async push(name: string, p: RunnerPush): Promise<void> {
    const node = this.node(name);
    node.lastSeen = this.now();
    const before = new Set(node.jobs);
    for (const r of p.replies ?? []) {
      const queue = this.queues.get(name) ?? [];
      // Only the runner a request was sent to can answer it.
      const asked = queue.find((q) => q.request.id === r.id)?.request;
      if (!asked) continue;
      // A job in an answer is newer than the last list, so whoever asked sees it as it is now.
      const job = isObject(r.data) ? r.data.job : undefined;
      if (isJob(job) && "jobId" in asked && job.id === asked.jobId) this.take(node, [job]);
      this.queues.set(name, queue.filter((q) => q.request.id !== r.id));
      this.replies.get(r.id)?.(r);
    }
    for (const { jobId, events } of p.events ?? []) {
      // Events arrive with their job or after it. Any others belong to a job that is no longer listed.
      const owner = this.owner(jobId) ?? (p.jobs?.some((j) => j.id === jobId) ? name : undefined);
      if (owner !== name) continue;
      this.events.set(jobId, [...(this.events.get(jobId) ?? []), ...events].slice(-EVENTS_MAX));
      await this.write(() => this.docs.put(`events/${jobId}`, this.events.get(jobId)));
    }
    if (p.host) node.host = p.host;
    if (p.jobs) this.take(node, p.jobs);
    if (p.known) {
      const known = new Set(p.known);
      node.jobs = node.jobs.filter((j) => known.has(j.id));
    }
    node.jobs = node.jobs.slice(0, JOBS_MAX);
    const fresh = node.jobs.filter((j) => !before.has(j));
    for (const j of fresh) await this.write(() => this.docs.put(`jobs/${j.id}`, j));
    if (p.host || p.known || fresh.length) await this.saveNodes();
    const kept = new Set(node.jobs.map((j) => j.id));
    await this.drop([...before].map((j) => j.id).filter((id) => !kept.has(id)));
    for (const w of [...this.watchers]) w();
  }

  private take(node: NodeState, jobs: JobView[]): void {
    const taken = new Set([...this.nodes.values()].filter((n) => n !== node).flatMap((n) => n.jobs.map((j) => j.id)));
    const fresh = jobs.filter((j) => !taken.has(j.id));
    const ids = new Set(fresh.map((j) => j.id));
    node.jobs = [...fresh, ...node.jobs.filter((j) => !ids.has(j.id))];
  }

  private async drop(ids: string[]): Promise<void> {
    for (const id of ids) {
      this.events.delete(id);
      await this.write(() => this.docs.delete(`jobs/${id}`));
      await this.write(() => this.docs.delete(`events/${id}`));
    }
  }

  // ---- caller side ----

  online(name: string): boolean {
    const n = this.nodes.get(name);
    return n !== undefined && this.now() - n.lastSeen < OFFLINE_MS;
  }

  nodeViews(): NodeView[] {
    return [...this.nodes.values()]
      .map((n) => ({ name: n.name, online: this.online(n.name), lastSeen: n.lastSeen ? new Date(n.lastSeen).toISOString() : null, ...(n.host ? { host: n.host } : {}) }))
      .sort((a, b) => (a.name < b.name ? -1 : 1));
  }

  async forget(name: string): Promise<void> {
    const ids = this.nodes.get(name)?.jobs.map((j) => j.id) ?? [];
    this.nodes.delete(name);
    this.queues.delete(name);
    for (const wake of [...(this.pollers.get(name) ?? [])]) wake();
    await this.saveNodes();
    await this.drop(ids);
  }

  jobs(): (JobView & { node: string })[] {
    return [...this.nodes.values()]
      .flatMap((n) => n.jobs.map((j) => ({ ...j, node: n.name })))
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  }

  job(id: string): (JobView & { node: string }) | undefined {
    return this.jobs().find((j) => j.id === id);
  }

  jobEvents(id: string): JobEvent[] {
    return this.events.get(id) ?? [];
  }

  owner(jobId: string): string | undefined {
    return this.job(jobId)?.node;
  }

  /** Where a request goes: the job's own computer, or for a new job one that has the repo, preferring a free slot. */
  route(op: Operation, wanted?: string): { node: string } | { error: string } {
    if ("jobId" in op && op.op !== "job.start") {
      const node = this.owner(op.jobId);
      if (!node) return { error: "unknown job id" };
      return this.online(node) ? { node } : { error: this.offlineText(node) };
    }
    const all = [...this.nodes.values()];
    if (all.length === 0) return { error: "no computer has connected yet; start the runner" };
    if (wanted && !this.nodes.has(wanted)) return { error: `unknown computer ${wanted}; see host_status` };
    let fit = wanted ? all.filter((n) => n.name === wanted) : all;
    if (op.op === "job.start") {
      const having = fit.filter((n) => n.host?.repos.includes(op.repo));
      if (having.length === 0 && fit.some((n) => this.online(n.name))) return { error: `no connected computer has a repo named ${op.repo}; see repos_list` };
      if (having.length) fit = having;
    }
    const up = fit.filter((n) => this.online(n.name));
    if (up.length === 0) return { error: this.offlineText(fit[0]!.name) };
    const free = (n: NodeState) => (n.host ? n.host.slots.max - n.host.slots.used : 0);
    up.sort((a, b) => free(b) - free(a) || (a.name < b.name ? -1 : 1));
    return { node: up[0]!.name };
  }

  private offlineText(name: string): string {
    const seen = this.nodes.get(name)?.lastSeen;
    return `${name} is offline${seen ? ` (last seen ${new Date(seen).toISOString()})` : ""}. Nothing was queued.`;
  }

  /** Sends one request and waits for the answer. `pending` means the computer has it or may still get it. */
  async request(op: Operation, wanted?: string, waitMs = REPLY_WAIT_MS): Promise<Outcome> {
    const to = this.route(op, wanted);
    if ("error" in to) return { ok: false, pending: false, error: to.error };
    const request = { ...op, id: randomToken("r", 15) } as RunnerRequest;
    const queue = this.queues.get(to.node) ?? [];
    this.queues.set(to.node, queue);
    if (queue.length >= 100) return { ok: false, pending: false, error: `${to.node} has too many waiting requests` };
    const reply = new Promise<RunnerReply | null>((resolve) => {
      const timer = setTimeout(() => finish(null), waitMs);
      const finish = (r: RunnerReply | null) => {
        clearTimeout(timer);
        this.replies.delete(request.id);
        resolve(r);
      };
      this.replies.set(request.id, finish);
    });
    queue.push({ request, addedAt: this.now(), sentAt: 0 });
    for (const wake of [...(this.pollers.get(to.node) ?? [])]) wake();
    const r = await reply;
    if (!r) return { ok: false, pending: true, error: `${to.node} has not answered yet` };
    return r.ok ? { ok: true, data: r.data } : { ok: false, pending: false, error: r.error ?? "the runner reported an error" };
  }

  /** Resolves when `changed()` turns true after a push, or after `ms`. */
  async until(changed: () => boolean, ms: number): Promise<void> {
    if (changed()) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.watchers.delete(check);
        resolve();
      };
      const check = () => {
        if (changed()) done();
      };
      const timer = setTimeout(done, ms);
      this.watchers.add(check);
    });
  }
}
