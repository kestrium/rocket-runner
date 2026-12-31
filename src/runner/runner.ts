// Ties the runner together: takes requests from the connector, does them, and pushes what changed.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EVENTS_MAX, REPLY_MAX } from "../contract.ts";
import type { AgentStatus, HostStatus, JobEvent, Operation, RunnerReply, RunnerRequest } from "../contract.ts";
import { errorText, sleep } from "../util.ts";
import { VERSION } from "../version.ts";
import { createAgents } from "./agents/index.ts";
import type { Config } from "./config.ts";
import type { Link } from "./link.ts";
import { JobManager } from "./manager.ts";
import { notify } from "./notify.ts";
import { listRepos, repoDirs } from "./repos.ts";
import { Store } from "./store.ts";

const PUSH_MS = 1500;
const HOST_MS = 20_000;
const AGENTS_MS = 10 * 60_000;
const FULL_MS = 10 * 60_000;
const CLEAN_MS = 3600_000;
const ANSWERED_MS = 10 * 60_000; // the connector gives up on a request long before
const JOBS_PER_PUSH = 25;

export interface RunnerOptions {
  cfg: Config;
  secrets: Record<string, string>;
  /** Command lines for the agents' hook (the address it asks is added) and for `rocket-runner delegate`. */
  hook: string;
  delegate: string;
  hookUrl(): string;
  log(line: string): void;
}

export class Runner {
  readonly manager: JobManager;
  readonly store: Store;
  private readonly o: RunnerOptions;
  private readonly agents: ReturnType<typeof createAgents>;
  private status: AgentStatus[] = [];
  private readonly done = new Map<string, Promise<RunnerReply>>();
  /** Answered requests that changed something, on disk, so that one repeated after a restart is not done twice. */
  private answered: { id: string; at: number; data: unknown }[] = [];
  private readonly answeredFile: string;
  private replies: RunnerReply[] = [];
  private changed = new Set<string>();
  private events: { jobId: string; event: JobEvent }[] = [];
  private wake: (() => void) | null = null;
  private readonly stopping = new AbortController();
  private timers: NodeJS.Timeout[] = [];

  constructor(o: RunnerOptions) {
    const { cfg, log } = o;
    this.o = o;
    this.store = new Store(join(cfg.home, "state"), log);
    this.answeredFile = join(cfg.home, "state", "answered.json");
    this.agents = createAgents(cfg, o.secrets, (url) => `${o.hook} ${url ?? o.hookUrl()}`, join(cfg.home, "run"), () => ({ ROCKET_JOB_TOKEN: this.manager.proofToken }));
    this.manager = new JobManager({
      cfg, store: this.store, agents: this.agents, hookUrl: o.hookUrl, delegate: o.delegate, log,
      onEvent: (jobId, event) => {
        this.events.push({ jobId, event });
        if (this.events.length > 5000) this.events.splice(0, 1000); // offline for long: the newest matter most
      },
      onChange: (id) => this.changed.add(id),
      onNews: (kind, job) => {
        this.wake?.();
        if (cfg.notify) void notify(cfg.notify, o.secrets.NOTIFY_KEY, kind, job, log);
      },
    });
  }

  async checkAgents(): Promise<AgentStatus[]> {
    this.status = await Promise.all(
      [...this.agents.values()].map(async ({ agent }) => {
        const c = await agent.check().catch((e) => ({ ready: false, detail: errorText(e) }));
        return { name: agent.name, ...c, models: agent.models, guarded: agent.guarded };
      }),
    );
    return this.status;
  }

  host(): HostStatus {
    const { cfg } = this.o;
    const free = this.manager.freeDiskGb();
    const alerts = [
      ...(this.manager.paused ? ["paused by the owner: no job starts until `rocket-runner resume`"] : []),
      ...(free < cfg.minFreeDiskGb ? [`only ${free.toFixed(1)} GB of disk is free: no job starts below ${cfg.minFreeDiskGb} GB`] : []),
      ...this.status.filter((a) => !a.ready).map((a) => `${a.name} cannot run: ${a.detail}`),
    ];
    return {
      asOf: new Date().toISOString(), platform: process.platform, version: VERSION, defaultAgent: cfg.defaultAgent, agents: this.status,
      slots: { used: this.manager.running.size, max: cfg.slots }, repos: [...repoDirs(cfg).keys()].sort(), alerts,
    };
  }

  async start(link: Link): Promise<void> {
    this.store.load();
    try {
      if (existsSync(this.answeredFile)) this.answered = JSON.parse(readFileSync(this.answeredFile, "utf8")) as typeof this.answered;
    } catch (e) {
      this.o.log(`answered.json could not be read: ${errorText(e)}`);
    }
    await this.checkAgents();
    await this.manager.recover();
    this.timers = [setInterval(() => this.manager.tick(), 5000), setInterval(() => void this.checkAgents(), AGENTS_MS)];
    const { cleanDays } = this.o.cfg;
    if (cleanDays) this.timers.push(setInterval(() => void this.manager.clean(cleanDays).then((l) => l.length && this.o.log(l.join("\n"))), CLEAN_MS));
    void this.pollLoop(link);
    void this.pushLoop(link);
  }

  async stop(): Promise<void> {
    this.stopping.abort();
    this.wake?.();
    this.timers.forEach(clearInterval);
    await this.manager.stop();
  }

  private async pollLoop(link: Link): Promise<void> {
    let failures = 0;
    while (!this.stopping.signal.aborted) {
      try {
        const requests = await link.poll(this.stopping.signal);
        if (failures) this.o.log("connected again");
        failures = 0;
        for (const r of requests) void this.serve(r);
      } catch (e) {
        if (this.stopping.signal.aborted) return;
        if (failures++ === 0) this.o.log(`cannot reach the connector, trying again: ${errorText(e)}`);
        await sleep(Math.min(30_000, 1000 * 2 ** Math.min(failures, 5)) * (0.5 + Math.random() / 2));
      }
    }
  }

  /** The connector sends a request again when no reply reached it, so each id is done once and answered as before. */
  private async serve(r: RunnerRequest): Promise<void> {
    let reply = this.done.get(r.id);
    if (!reply) {
      reply = this.once(r).then(
        (data): RunnerReply => (JSON.stringify(data).length > REPLY_MAX ? { id: r.id, ok: false, error: "the answer is too large; ask for less" } : { id: r.id, ok: true, data }),
        (e): RunnerReply => ({ id: r.id, ok: false, error: errorText(e).slice(0, 1000) }),
      );
      this.done.set(r.id, reply);
      if (this.done.size > 500) this.done.delete(this.done.keys().next().value!);
    }
    this.replies.push(await reply);
    this.wake?.();
  }

  private async once(r: RunnerRequest): Promise<unknown> {
    const before = this.answered.find((a) => a.id === r.id);
    if (before) return "jobId" in r ? { job: this.manager.view(this.manager.job(r.jobId)) } : before.data;
    const data = await this.handle(r);
    if (["job.message", "job.decide", "job.cancel"].includes(r.op)) {
      const t = Date.now();
      this.answered = [...this.answered.filter((a) => t - a.at < ANSWERED_MS), { id: r.id, at: t, data: "jobId" in r ? null : data }];
      try {
        writeFileSync(this.answeredFile, JSON.stringify(this.answered), { mode: 0o600 });
      } catch (e) {
        this.o.log(`answered.json not written: ${errorText(e)}`);
      }
    }
    return data;
  }

  private async handle(r: Operation): Promise<unknown> {
    const m = this.manager;
    switch (r.op) {
      case "repos.list": return listRepos(this.o.cfg);
      case "job.start": return { job: m.start(r) };
      case "job.message": return { job: m.message(r.jobId, r.text, r.mode, r.by, r.approver === true) };
      case "job.decide": return { job: m.decide(r.jobId, r.hold, r.allow, r.by) };
      case "job.cancel": return { job: m.cancel(r.jobId, r.by) };
      case "job.diff": return m.diff(r.jobId);
    }
    throw new Error(`this runner does not know ${(r as { op: string }).op}; update it`);
  }

  private async pushLoop(link: Link): Promise<void> {
    let fullAt = 0;
    let hostAt = 0;
    while (!this.stopping.signal.aborted) {
      if (Date.now() - fullAt > FULL_MS) {
        this.manager.views().forEach((v) => this.changed.add(v.id));
        fullAt = Date.now();
      }
      const views = this.changed.size || this.manager.running.size ? this.manager.views() : [];
      const known = this.changed.size ? views.map((v) => v.id) : undefined;
      const jobs = views.filter((v) => this.changed.has(v.id)).slice(0, JOBS_PER_PUSH);
      const replies = this.replies.splice(0, 5);
      const events = this.events.splice(0, EVENTS_MAX);
      const host = Date.now() - hostAt > HOST_MS || known !== undefined;
      const more = this.changed.size > JOBS_PER_PUSH;
      const sent = more ? jobs.map((j) => j.id) : [...this.changed]; // ids no longer reported need no push of their own
      sent.forEach((id) => this.changed.delete(id));
      try {
        if (replies.length || events.length || known || host) {
          const byJob = new Map<string, JobEvent[]>();
          for (const { jobId, event } of events) byJob.set(jobId, [...(byJob.get(jobId) ?? []), event]);
          await link.push({
            ...(replies.length ? { replies } : {}), ...(known ? { jobs, known } : {}),
            ...(events.length ? { events: [...byJob].map(([jobId, list]) => ({ jobId, events: list })) } : {}),
            ...(host ? { host: this.host() } : {}),
          });
          if (host) hostAt = Date.now();
        }
      } catch {
        // The poll loop reports the outage. Everything goes again, and all jobs with it: the connector may be new.
        this.replies.unshift(...replies);
        this.events.unshift(...events);
        fullAt = 0;
        await sleep(3000);
        continue;
      }
      if (more || this.replies.length || this.events.length) continue;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, PUSH_MS);
        this.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.wake = null;
    }
  }
}
