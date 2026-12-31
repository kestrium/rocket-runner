// Settings: one JSON file in the Rocket folder (~/.rocket-runner, or ROCKET_RUNNER_HOME). A typo or a wrong type stops
// the start with a sentence that names the setting, since a gate that silently fails to parse is worse than none.
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { NAME_RE, REPO_RE } from "../contract.ts";
import { errorText, isObject } from "../util.ts";

export const BUILT_IN_GATES = ["push-main", "merge", "deploy", "publish", "migrate", "repo-admin", "send"] as const;

export interface AgentConfig {
  type: "claude" | "codex" | "command";
  /** The program, and for type "command" its arguments. Looked up on PATH unless it is a path. */
  command: string[];
  models: string[];
  defaultModel?: string;
  /** Extra arguments for claude and codex. */
  args: string[];
  /** Variables this agent may see besides the basics, from secrets.env or the runner's own environment. */
  secrets: string[];
  /** Claude only: its permission mode. */
  permissionMode: string;
  /** Codex only: reasoning effort. */
  effort?: string;
  /** Type "command" has no hook to stop a held action, so it runs only when this is true. */
  allowUnguarded: boolean;
}

export interface Gates {
  /** Built-in gate name to the repos it covers. */
  builtIn: Record<string, "*" | string[]>;
  custom: { name: string; pattern: RegExp; repos: "*" | string[] }[];
  protectedBranches: string[];
}

export interface Config {
  home: string;
  name: string;
  port: number;
  publicUrl?: string;
  tunnel: boolean;
  relay?: string;
  allowedOrigins?: string[];
  projectsDir: string;
  repos: Record<string, string>;
  slots: number;
  defaultAgent: string;
  agents: Record<string, AgentConfig>;
  worktrees: "always" | "when-busy" | "never";
  gates: Gates;
  approvalHours: number;
  stallMinutes: number;
  minFreeDiskGb: number;
  checkpoints: { minutes: number[]; every: number; agent: string; model?: string } | null;
  maxChildren: number;
  /** Worktrees of jobs that ended this many days ago are removed once their work is committed. 0: never by itself. */
  cleanDays: number;
  notify?: { url: string; on: string[] };
  instructions: string;
}

export function homeDir(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.ROCKET_RUNNER_HOME || join(homedir(), ".rocket-runner"));
}

export function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") || p.startsWith("~\\") ? join(homedir(), p.slice(1)) : p;
}

class Reader {
  private readonly raw: Record<string, unknown>;
  private readonly at: string;
  constructor(raw: unknown, at: string, known: string[]) {
    if (!isObject(raw)) throw new Error(`${at || "the config file"} must be an object`);
    this.raw = raw;
    this.at = at ? `${at}.` : "";
    const odd = Object.keys(raw).find((k) => !known.includes(k) && k !== "$schema");
    if (odd) throw new Error(`unknown setting ${this.at}${odd}; known: ${known.join(", ")}`);
  }
  has(k: string): boolean {
    return this.raw[k] !== undefined;
  }
  get(k: string): unknown {
    return this.raw[k];
  }
  fail(k: string, want: string): never {
    throw new Error(`${this.at}${k} must be ${want}`);
  }
  text(k: string, fallback: string): string {
    const v = this.raw[k] ?? fallback;
    return typeof v === "string" ? v : this.fail(k, "text");
  }
  oneOf<T extends string>(k: string, options: readonly T[], fallback: T): T {
    const v = this.raw[k] ?? fallback;
    return options.includes(v as T) ? (v as T) : this.fail(k, `one of ${options.join(", ")}`);
  }
  number(k: string, fallback: number, min: number, max: number): number {
    const v = this.raw[k] ?? fallback;
    return typeof v === "number" && v >= min && v <= max ? v : this.fail(k, `a number from ${min} to ${max}`);
  }
  flag(k: string, fallback: boolean): boolean {
    const v = this.raw[k] ?? fallback;
    return typeof v === "boolean" ? v : this.fail(k, "true or false");
  }
  list(k: string, fallback: string[]): string[] {
    const v = this.raw[k] ?? fallback;
    return Array.isArray(v) && v.every((x) => typeof x === "string") ? v : this.fail(k, "a list of texts");
  }
  dir(k: string, fallback: string): string {
    const v = expandHome(this.text(k, fallback));
    return isAbsolute(v) ? resolve(v) : this.fail(k, "a full path (or one starting with ~)");
  }
}

const NEWS = ["needs_approval", "done", "failed"];
const CLAUDE_MODELS = ["opus", "sonnet", "haiku"];

function readAgent(name: string, raw: unknown): AgentConfig {
  const at = `agents.${name}`;
  if (!NAME_RE.test(name)) throw new Error(`${at}: an agent name is lowercase letters, digits, - and _`);
  const r = new Reader(raw, at, ["type", "command", "models", "defaultModel", "args", "secrets", "permissionMode", "effort", "allowUnguarded"]);
  const type = r.oneOf("type", ["claude", "codex", "command"], (name === "claude" || name === "codex" ? name : "command") as AgentConfig["type"]);
  const given = r.get("command");
  const command = typeof given === "string" ? [given] : r.list("command", type === "command" ? [] : [type]);
  if (!command[0]) throw new Error(`${at}.command is required: the program and its arguments`);
  const models = r.list("models", type === "claude" ? CLAUDE_MODELS : []);
  const agent: AgentConfig = {
    type, command: [expandHome(command[0]), ...command.slice(1)], models,
    args: r.list("args", []), secrets: r.list("secrets", []),
    permissionMode: r.text("permissionMode", "bypassPermissions"),
    allowUnguarded: r.flag("allowUnguarded", false),
  };
  if (r.has("defaultModel")) agent.defaultModel = r.text("defaultModel", "");
  if (r.has("effort")) agent.effort = r.text("effort", "");
  if (agent.defaultModel && models.length && !models.includes(agent.defaultModel)) throw new Error(`${at}.defaultModel is not in ${at}.models`);
  if (type === "command" && !agent.allowUnguarded) {
    throw new Error(`${at} is a plain command, so nothing can hold its deploys or pushes for approval. Set ${at}.allowUnguarded to true if you accept that.`);
  }
  return agent;
}

function readRepos(at: string, v: unknown): "*" | string[] {
  if (v === true || v === "*") return "*";
  if (v === false) return [];
  if (Array.isArray(v) && v.every((x) => typeof x === "string")) return v;
  throw new Error(`${at} must be true, false or a list of repo names`);
}

function readGates(raw: unknown): Gates {
  const r = new Reader(raw, "gates", [...BUILT_IN_GATES, "custom", "protectedBranches"]);
  const builtIn: Gates["builtIn"] = {};
  for (const g of BUILT_IN_GATES) builtIn[g] = r.has(g) ? readRepos(`gates.${g}`, r.get(g)) : "*";
  const list = r.get("custom") ?? [];
  if (!Array.isArray(list)) r.fail("custom", "a list");
  const custom = (list as unknown[]).map((c, i) => {
    const at = `gates.custom[${i}]`;
    const x = new Reader(c, at, ["name", "pattern", "repos"]);
    const name = x.text("name", "");
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(name) || (BUILT_IN_GATES as readonly string[]).includes(name)) x.fail("name", "a new gate name: lowercase letters, digits and -");
    if (!x.text("pattern", "")) x.fail("pattern", "a regular expression");
    try {
      return { name, pattern: new RegExp(x.text("pattern", ""), "i"), repos: x.has("repos") ? readRepos(`${at}.repos`, x.get("repos")) : ("*" as const) };
    } catch (e) {
      throw new Error(`${at}: ${errorText(e)}`);
    }
  });
  return { builtIn, custom, protectedBranches: r.list("protectedBranches", ["main", "master", "production"]) };
}

function httpUrl(r: Reader, k: string): string | undefined {
  if (!r.has(k)) return undefined;
  let u: URL;
  try {
    u = new URL(r.text(k, ""));
  } catch {
    return r.fail(k, "a full address, such as https://rocket.example.com");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) r.fail(k, "an https address");
  return u.href.replace(/\/+$/, "");
}

const KEYS = [
  "name", "port", "publicUrl", "tunnel", "relay", "allowedOrigins", "projectsDir", "repos", "slots", "defaultAgent", "agents", "worktrees", "gates",
  "approvalHours", "stallMinutes", "minFreeDiskGb", "checkpoints", "maxChildren", "cleanDays", "notify", "instructions",
];

export function parseConfig(raw: unknown, home: string): Config {
  const r = new Reader(raw, "", KEYS);
  const name = r.text("name", hostname().split(".")[0]!.toLowerCase().replace(/[^a-z0-9_-]/g, "-").replace(/^[-_]+/, "").slice(0, 40) || "desktop");
  if (!NAME_RE.test(name)) r.fail("name", "lowercase letters, digits, - and _");
  const agentsRaw = r.get("agents") ?? { claude: {} };
  if (!isObject(agentsRaw) || Object.keys(agentsRaw).length === 0) r.fail("agents", "an object with at least one agent");
  const agents = Object.fromEntries(Object.entries(agentsRaw as object).map(([k, v]) => [k, readAgent(k, v)]));
  const defaultAgent = r.text("defaultAgent", Object.keys(agents)[0]!);
  if (!agents[defaultAgent]) r.fail("defaultAgent", `one of ${Object.keys(agents).join(", ")}`);
  const repos: Record<string, string> = {};
  const reposRaw = new Reader(r.get("repos") ?? {}, "repos", Object.keys((r.get("repos") as object) ?? {}));
  for (const k of Object.keys((r.get("repos") as object) ?? {})) {
    if (!REPO_RE.test(k)) throw new Error(`repos.${k}: a repo name is letters, digits, dot, - and _`);
    repos[k] = reposRaw.dir(k, "");
  }
  const cfg: Config = {
    home, name, repos, agents, defaultAgent,
    port: r.number("port", 4317, 0, 65535),
    tunnel: r.flag("tunnel", false),
    projectsDir: r.dir("projectsDir", "~/projects"),
    slots: Math.floor(r.number("slots", 2, 1, 64)),
    worktrees: r.oneOf("worktrees", ["always", "when-busy", "never"], "always"),
    gates: readGates(r.get("gates") ?? {}),
    approvalHours: r.number("approvalHours", 4, 0.1, 720),
    stallMinutes: r.number("stallMinutes", 45, 5, 1440),
    minFreeDiskGb: r.number("minFreeDiskGb", 2, 0, 10_000),
    maxChildren: Math.floor(r.number("maxChildren", 4, 0, 50)),
    cleanDays: r.number("cleanDays", 0, 0, 3650),
    checkpoints: null,
    instructions: r.text("instructions", ""),
  };
  const [publicUrl, relay] = [httpUrl(r, "publicUrl"), httpUrl(r, "relay")];
  if (publicUrl) cfg.publicUrl = new URL(publicUrl).origin;
  if (relay) cfg.relay = new URL(relay).origin;
  if (r.has("allowedOrigins")) cfg.allowedOrigins = r.list("allowedOrigins", []);
  if (r.get("checkpoints") !== false) {
    const c = new Reader(r.get("checkpoints") ?? {}, "checkpoints", ["minutes", "every", "agent", "model"]);
    const minutes = c.get("minutes") ?? [60, 120, 240, 480];
    if (!Array.isArray(minutes) || !minutes.length || !minutes.every((m, i) => typeof m === "number" && m > (i ? minutes[i - 1] : 0))) c.fail("minutes", "a rising list of numbers");
    const agent = c.text("agent", defaultAgent);
    if (!agents[agent]) c.fail("agent", `one of ${Object.keys(agents).join(", ")}`);
    cfg.checkpoints = { minutes: minutes as number[], every: c.number("every", 480, 1, 100_000), agent };
    if (c.has("model")) cfg.checkpoints.model = c.text("model", "");
  }
  if (r.has("notify")) {
    const n = new Reader(r.get("notify"), "notify", ["url", "on"]);
    const on = n.list("on", NEWS);
    if (!on.every((x) => NEWS.includes(x))) n.fail("on", `a list with any of ${NEWS.join(", ")}`);
    if (!n.has("url")) n.fail("url", "set to the address to call");
    cfg.notify = { url: httpUrl(n, "url")!, on };
  }
  return cfg;
}

export function loadConfig(home = homeDir()): Config {
  const file = join(home, "config.json");
  if (!existsSync(file)) throw new Error(`no config at ${file}; run: rocket-runner init`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch (e) {
    throw new Error(`${file} is not valid JSON: ${errorText(e)}`);
  }
  try {
    return parseConfig(raw, home);
  } catch (e) {
    throw new Error(`${file}: ${errorText(e)}`);
  }
}

/** A gate that names a repo nobody has would silently hold nothing there, so it stops the start. */
export function checkGateRepos(gates: Gates, known: string[]): void {
  const lists: [string, "*" | string[]][] = [...Object.entries(gates.builtIn).map(([k, v]): [string, "*" | string[]] => [`gates.${k}`, v]), ...gates.custom.map((c): [string, "*" | string[]] => [`gates.custom ${c.name}`, c.repos])];
  for (const [at, repos] of lists) {
    const odd = repos === "*" ? undefined : repos.find((r) => !known.includes(r));
    if (odd !== undefined) throw new Error(`${at} names ${odd}, which is no repo here; there is ${known.join(", ") || "none"}`);
  }
}

/** KEY=value lines from secrets.env. Values reach an agent only when its `secrets` list names them. */
export function loadSecrets(home: string): Record<string, string> {
  const file = join(home, "secrets.env");
  if (!existsSync(file)) return {};
  if (process.platform !== "win32" && (statSync(file).mode & 0o077) !== 0) throw new Error(`${file} can be read by other users; run: chmod 600 ${file}`);
  const out: Record<string, string> = {};
  for (const line of readFileSync(file, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_]\w*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) out[m[1]!] = m[2]!.replace(/^(["'])(.*)\1$/, "$2");
  }
  return out;
}
