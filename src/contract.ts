// The shapes the runner (on your computer) and the connector (the MCP endpoint) exchange.
// The runner only ever connects out: it long-polls for requests and pushes what changed.
//
//   GET  /runner/poll?wait=25   RunnerRequest[] waiting for this runner
//   POST /runner/push           RunnerPush: replies, job list, events, host status

/** Sent as x-rocket-contract on every runner call. A connector refuses a runner that speaks another version. */
export const CONTRACT = "1";

export const TEXT_MAX = 20_000; // a prompt or message
export const REPLY_MAX = 200_000; // JSON size of one reply
export const JOBS_MAX = 100; // jobs a runner reports: every open one, then the newest
export const EVENTS_MAX = 200; // events kept per job by the connector, and most in one push
export const POLL_MAX_S = 25;

export const JOB_ID_RE = /^j[A-Za-z0-9_-]{8,40}$/;
export const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
export const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
/** `<gate>:<target>`, for example `push-main:my-app` or `send:send_email`. */
export const ACTION_RE = /^[a-z][a-z0-9-]{0,39}:[A-Za-z0-9._-]{1,100}$/;

export const HOLD_RE = /^h[A-Za-z0-9_-]{16}$/;

export type JobState =
  | "queued" // waiting for a free slot
  | "running"
  | "waiting" // the agent's plan hit a usage limit; resumes by itself at resumeAt
  | "needs_approval" // the turn ended with at least one held action
  | "done" // the turn ended; the session takes follow-ups
  | "failed"
  | "cancelled";

/** An action the guard stopped. It stays held until someone with approval rights decides. */
export interface Hold {
  /** Stands for this exact command. A decision names it, so it can only cover what the owner was shown. */
  id: string;
  action: string;
  detail: string;
  at: string;
}

export interface Checkpoint {
  at: string;
  minute: number;
  verdict: "continue" | "correct" | "stop";
  reason: string;
}

export interface JobView {
  id: string;
  title: string;
  repo: string;
  agent: string;
  model?: string;
  state: JobState;
  startedBy?: string;
  parentId?: string;
  branch?: string;
  createdAt: string;
  updatedAt: string;
  resumeAt?: string;
  activeMinutes: number;
  turns: number;
  costUsd?: number;
  lastActivity?: string;
  pendingMessages: number;
  approvals: string[];
  holds: Hold[];
  checkpoints: Checkpoint[];
  result?: string;
  error?: string;
}

export type JobEventType = "tool" | "text" | "turn" | "message" | "checkpoint" | "approval" | "error" | "state";

export interface JobEvent {
  at: string;
  type: JobEventType;
  text: string;
}

export interface AgentStatus {
  name: string;
  ready: boolean;
  detail: string;
  models: string[];
  guarded: boolean;
}

export interface HostStatus {
  asOf: string;
  platform: string;
  version: string;
  defaultAgent: string;
  agents: AgentStatus[];
  slots: { used: number; max: number };
  repos: string[];
  alerts: string[];
}

export type Operation =
  | { op: "repos.list" }
  | {
      op: "job.start";
      jobId: string;
      title: string;
      repo: string;
      prompt: string;
      agent?: string;
      model?: string;
      worktree?: boolean;
      approvals?: string[];
      by: string;
    }
  /** `approver`: whether the sender may approve held actions. A message from anyone else ends approvals given in advance. */
  | { op: "job.message"; jobId: string; text: string; mode: "queue" | "interrupt"; by: string; approver?: boolean }
  | { op: "job.decide"; jobId: string; hold: string; allow: boolean; by: string }
  | { op: "job.cancel"; jobId: string; by: string }
  | { op: "job.diff"; jobId: string };

export type RunnerRequest = Operation & { id: string };

export interface RunnerReply {
  id: string;
  ok: boolean;
  data?: unknown;
  error?: string;
}

export interface RunnerPush {
  replies?: RunnerReply[];
  /** Jobs that changed since the last push. */
  jobs?: JobView[];
  /** Every job the runner still reports; the connector forgets the rest. */
  known?: string[];
  events?: { jobId: string; events: JobEvent[] }[];
  host?: HostStatus;
}
