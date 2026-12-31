// What the job manager needs from a coding agent. A new agent is one file that implements Agent, plus a line in
// index.ts; a CLI that only needs a prompt on stdin works through type "command" with no code at all.

export type AgentEvent =
  | { kind: "session"; id: string }
  | { kind: "tool"; name: string; hint: string }
  | { kind: "text"; text: string }
  | { kind: "tool_error"; text: string }
  /** The plan refused a request. Unix milliseconds, when the agent says when it resets. */
  | { kind: "limit"; resetsAt?: number }
  | { kind: "result"; ok: boolean; text: string; costUsd?: number };

export interface Turn {
  cwd: string;
  prompt: string;
  model?: string;
  /** Session to continue. Absent on the first turn. */
  session?: string;
  /** What the agent's process may see, complete: it does not inherit the runner's environment. */
  env: NodeJS.ProcessEnv;
  onEvent(e: AgentEvent): void;
  onStart?(pid: number): void;
}

export interface Ended {
  code: number;
  stderr: string;
}

export interface TurnHandle {
  kill(): void;
  /** Never rejects. */
  done: Promise<Ended>;
}

export interface Agent {
  name: string;
  models: string[];
  defaultModel?: string;
  /** True when a hook asks the guard before every command. */
  guarded: boolean;
  /** Whether a job could start now, and why not. Must not spend usage. */
  check(): Promise<{ ready: boolean; detail: string }>;
  run(turn: Turn): TurnHandle;
}

export interface AgentDeps {
  /** Command line the agent runs before each tool call. Exits 2 to block. It asks at `url`, or where the runner listens now. */
  hook(url?: string): string;
  /** Folder for files an agent needs, such as its hook settings. */
  dir: string;
  /** Rocket's own files, which no agent may read. */
  hidden: string[];
  /** The basic environment every agent gets, plus the names its config lists. */
  env: NodeJS.ProcessEnv;
}
