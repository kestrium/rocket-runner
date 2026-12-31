// Decides whether a tool call may run, before it runs. The agent's hook (hook.ts) asks and the runner answers here, so
// approvals live in the runner's memory and there is no approvals file for a job to edit.
//
// What this is: a reader of commands that stops an obedient or confused agent at the actions you chose. What it is
// not: a sandbox. A job runs as you, and code it writes and runs can do what you can do. SECURITY.md covers what to
// add when that matters.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { isObject } from "../util.ts";
import type { Gates } from "./config.ts";
import { GATED_PROGRAMS, builtInGate, ghTarget, toolGate } from "./gates.ts";
import { flattenPowerShell, hidesProgram } from "./powershell.ts";
import { inside } from "./repos.ts";
import { REPO_TOP, Unreadable, splitCommands } from "./shell.ts";
import type { Command, Dialect } from "./shell.ts";

export interface ToolCall {
  tool: string;
  input: Record<string, unknown>;
  cwd: string;
  /** How the agent's shell tool reads a command. Codex uses PowerShell on Windows. */
  dialect: Dialect;
}

/** Where a folder is: the repo's name, whether the config knows that repo, its top folder, and the folder below it. */
export interface Place {
  repo: string;
  known: boolean;
  root: string;
  folder: string;
}

export interface GuardContext {
  gates: Gates;
  /** The Rocket folder. Jobs may not touch it; their worktrees are elsewhere. */
  home: string;
  /** Null outside any repo. */
  place(dir: string): Promise<Place | null>;
  /** Whether the config knows a repo of this name. */
  knows(repo: string): boolean;
  /** The branch checked out in a folder and the one a bare `git push` there would update. Empty when unreadable. */
  branches(dir: string): Promise<string[]>;
  hasBranch(dir: string, name: string): Promise<boolean>;
}

/** `key` stands for everything that decides what the command does: its full text, scripts it runs, and where it runs. */
export type Finding = { kind: "gate"; action: string; detail: string; key: string; dir: string } | { kind: "refuse"; reason: string };

class Refusal extends Error {}

const SHELL_TOOLS = new Set(["Bash", "Monitor", "PowerShell", "shell", "exec_command"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "cmd", "powershell", "pwsh"]);
/** Words that stand in front of the command that runs. Wrappers with options of their own are searched instead. */
const PREFIXES = new Set(["time", "nohup", "command", "exec", "do", "then", "else", "elif", "if", "while", "until", "!", "builtin"]);
/** Programs whose arguments are only text or files, so a gated name among them runs nothing. */
const TEXT_PROGRAMS = new Set(
  "echo printf grep egrep rg ag cat bat ls dir sed awk which where type man test [ [[ mkdir rm cp mv touch head tail wc diff jq less more code export set declare local alias unset git gh glab cd ln chmod curl wget tee sort uniq cut tr basename dirname write-host write-output write-error get-content select-string get-childitem get-command docker podman".split(" "),
);
const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const NOT_SCRIPTS = new Set("install i ci add remove rm publish init create config login whoami view ls list audit outdated pack version link exec dlx x why update up upgrade store cache set policies node dedupe prune".split(" "));
const OWNER_COMMANDS = ["watch", "approve", "deny", "token", "owner-key", "pause", "resume", "clean", "status", "start", "relay", "init"];
const SCRIPT_MAX = 1_000_000;
const DEPTH_MAX = 5;
/** Text that names something a gate covers. Used only where the reader itself has to give up. */
const SUSPECT = /\b(push|publish|deploy|redeploy|promote|merge|migrate|--prod(uction)?|release|apply|destroy)\b/i;
const HIDDEN = "this PowerShell hides which program it runs. Write the command out plainly.";

const program = (word: string) =>
  word === "@railway/cli" ? "railway" : basename(word.replace(/\\/g, "/")).replace(/(.)@[\w.^~-]+$/, "$1").replace(/\.(cmd|exe|ps1|bat)$/i, "").toLowerCase();
const has = (words: string[], ...any: string[]) => any.some((x) => words.includes(x));
const some = (words: string[], re: RegExp) => words.some((w) => re.test(w));

/** Holds are shown to people and stored, so a password in an address or an option never goes into one. */
export function redact(s: string): string {
  return s
    .replace(/(:\/\/)[^\s/"'@]*@/g, "$1***@")
    .replace(/((?:token|secret|password|passwd|api[_-]?key)["']?\s*[=: ]\s*["']?)[^\s"',}]+/gi, "$1***")
    .replace(/\b(sk|ghp|gho|github_pat|npm|xox[abp]|rk[a-z])[_-][A-Za-z0-9_-]{12,}/g, "$1_***");
}

class Judge {
  readonly found: Extract<Finding, { kind: "gate" }>[] = [];
  private readonly seen = new Set<string>();
  private readonly ctx: GuardContext;
  private readonly text: string;
  private dir: string;
  private back: string[] = [];
  /** Scripts the command runs, as they are now. */
  private readonly sources: string[] = [];
  /** Branches a checkout earlier on the line may have left us on. `null` when that cannot be told. */
  private switched: { dir: string; to: string[] | null } | null = null;

  constructor(ctx: GuardContext, dir: string, text: string) {
    this.ctx = ctx;
    this.dir = dir;
    this.text = text.trim();
  }

  async line(text: string, dialect: Dialect, depth = 0): Promise<void> {
    if (dialect === "powershell" && hidesProgram(text)) throw new Refusal(HIDDEN);
    let commands: Command[];
    try {
      commands = splitCommands(dialect === "powershell" ? flattenPowerShell(text) : text, dialect);
    } catch (e) {
      if (!(e instanceof Unreadable)) throw e;
      // A script on disk may use syntax beyond this reader. That matters only if it could do something held.
      if (depth > 0 && !SUSPECT.test(text)) return;
      throw new Refusal(`this command could not be read: ${e.message}. Write it more simply, or run its parts one by one.`);
    }
    const scopes: { dir: string; back: string[] }[] = [];
    for (const c of commands) {
      if (c.scope === "open") scopes.push({ dir: this.dir, back: [...this.back] });
      else if (c.scope === "close") {
        const s = scopes.pop();
        if (s) ({ dir: this.dir, back: this.back } = s);
      } else await this.command(c, dialect, depth);
    }
  }

  private async command(c: Command, dialect: Dialect, depth: number): Promise<void> {
    for (const w of [...c.words, ...(c.outputs ?? []), ...(c.input ? [c.input] : [])]) this.refuseHome(w);
    const words = [...c.words];
    const assigned: string[] = [];
    for (;;) {
      const w = words[0];
      if (w === undefined) return;
      if (/^[A-Za-z_]\w*=/.test(w)) assigned.push(words.shift()!);
      else if (PREFIXES.has(program(w))) {
        words.shift();
        while (words[0]?.startsWith("-")) words.shift();
      } else break;
    }
    const first = words[0]!;
    const p = program(first);
    const rest = words.slice(1);
    this.refuseOwner(p, words);

    if (["cd", "chdir", "pushd", "popd", "set-location", "sl"].includes(p)) return this.moveTo(p, rest);
    if (p === "eval") return this.nested(rest.join(" "), dialect, depth);
    if (p === "source" || p === ".") return rest[0] ? this.script(rest[0], dialect, depth, true) : undefined;
    if (SHELLS.has(p)) return this.shell(p, rest, c, depth);
    if (first.includes("$") && some(rest, SUSPECT)) throw new Refusal("the name of the program is in a variable. Write the command out plainly.");

    const call = rest.findIndex((w) => w === "-c" || w === "--call");
    if (call >= 0 && rest[call + 1] && (["npx", "bunx", "pnpx"].includes(p) || rest[0] === "exec")) await this.nested(rest[call + 1]!, "sh", depth);
    if (PACKAGE_MANAGERS.has(p) || ["turbo", "nx", "lerna", "node"].includes(p)) await this.packageScripts(p, rest, depth);
    if (["make", "gmake"].includes(p)) await this.makeTargets(rest, depth);
    if (p === "git" && rest.includes("foreach")) await this.nested(rest.slice(rest.indexOf("foreach") + 1).filter((w) => w !== "--recursive").join(" "), dialect, depth);

    const plain = [...assigned, p, ...rest].join(" ");
    // What a database program reads from a file or a pipe counts as well as its arguments.
    const fed = ["psql", "mysql", "sqlcmd"].includes(p) ? [...(c.input || (c.piped && !c.stdin) ? ["--file"] : []), c.stdin ?? ""] : [];
    const hit = await this.gateFor(p, [...rest, ...fed]);
    if (hit) await this.hold(hit.gate, hit.dir, plain, this.ctx.gates.builtIn[hit.gate] ?? "*", hit.repo);
    const verb = rest.find((w) => !w.startsWith("-")) ?? "";
    // `npm install vercel` names a program without running it.
    const isText = TEXT_PROGRAMS.has(p) || (PACKAGE_MANAGERS.has(p) && NOT_SCRIPTS.has(verb) && !["exec", "dlx", "x"].includes(verb));
    for (const g of this.ctx.gates.custom) {
      const tails = isText ? [[p, ...rest]] : [p, ...rest].slice(0, 30).map((_, i, all) => [...all, ...rest.slice(29)].slice(i));
      if (tails.some((t) => g.pattern.test(t.join(" ")))) await this.hold(g.name, this.dir, plain, g.repos);
    }
    if (hit) return;
    if (!isText || ((p === "docker" || p === "podman") && has(rest, "exec", "run"))) {
      // Whatever runs another program names it somewhere: `npx x`, `sudo -u me x`, `dotenv -e file -- x`, `find -exec x`.
      const at = rest.findIndex((w, i) => GATED_PROGRAMS.has(program(w)) || (SHELLS.has(program(w)) && some(rest.slice(i + 1, i + 3), /^(-[a-z]*c|-command|\/[ck])$/i)));
      if (at >= 0) return this.command({ words: [...assigned, ...rest.slice(at)] }, dialect, depth);
    }
    // A script started by its path: read what is in it.
    if (/[\\/]/.test(first) || /\.(sh|bash|ps1|cmd|bat)$/i.test(first)) {
      await this.script(first, /\.ps1$/i.test(first) ? "powershell" : "sh", depth, /[\\/].*\.(sh|bash|ps1)$/i.test(first));
    }
  }

  private async shell(p: string, rest: string[], c: Command, depth: number): Promise<void> {
    const next: Dialect = p === "powershell" || p === "pwsh" ? "powershell" : "sh";
    // -EncodedCommand and its short forms carry the command where nobody can read it.
    if (next === "powershell" && some(rest, /^[-/]e(c|n|nc|nco\w*)?$/i)) throw new Refusal(HIDDEN);
    const i = rest.findIndex((w) => /^(-[a-z]*c|-command|\/\/?[ck])$/i.test(w));
    if (i >= 0) return this.nested(rest.slice(i + 1).join(" "), next, depth);
    const file = rest.find((w, n) => !w.startsWith("-") && !/^(-o|\+o|-O|-ExecutionPolicy|-ep)$/i.test(rest[n - 1] ?? ""));
    if (file && p !== "cmd" && !rest.includes("-s")) return this.script(file, next, depth, true);
    if (c.stdin !== undefined) return this.nested(c.stdin, next, depth);
    if (c.input) return this.script(c.input, next, depth, true);
    if (c.piped) throw new Refusal("a shell that is fed by a pipe cannot be checked. Save the script to a file, then run that file in a separate call.");
  }

  private async moveTo(p: string, rest: string[]): Promise<void> {
    const to = rest.find((w) => w !== "--" && !/^-(path|literalpath|P|L)$/i.test(w));
    if (p === "popd" || to === "-") {
      const last = this.back.pop();
      if (last === undefined) throw new Refusal("it is unclear which folder this goes back to. Name the folder.");
      this.dir = last;
      return;
    }
    this.back.push(this.dir);
    this.dir = to === undefined ? homedir() : to.startsWith(REPO_TOP) ? resolve(((await this.ctx.place(this.dir))?.root ?? this.dir) + to.slice(REPO_TOP.length)) : this.path(to);
  }

  private path(p: string, from = this.dir): string {
    let full = p
      .replace(/^(~|\$HOME|\$\{HOME\}|\$env:USERPROFILE|%USERPROFILE%)(?=$|[\\/])/i, () => homedir())
      .replace(/\$(?:env:)?\{?([A-Za-z_]\w*)\}?/gi, (all, name: string) => process.env[name] ?? all);
    if (process.platform === "win32") full = full.replace(/^\/([a-z])(?=\/|$)/i, "$1:/");
    return isAbsolute(full) ? resolve(full) : resolve(from, full);
  }

  // ---- Rocket's own things ----

  private refuseHome(word: string): void {
    if (!/[\\/~.$%]/.test(word) || word.length > 1000) return;
    // `--file=path` and `@path` carry a path behind something else.
    for (const part of [word, word.replace(/^[^=]*=/, ""), word.replace(/^@/, "")]) if (this.isHome(part)) throw new Refusal(OFF_LIMITS);
  }

  private isHome(word: string): boolean {
    const glob = word.search(/[*?[{]/);
    if (glob < 0) return inside(this.path(word), this.ctx.home);
    // `~/.rock*` could be it. `~/*` could be anything, and is left alone.
    const before = this.path(word.slice(0, glob) + "x").slice(0, -1).toLowerCase();
    const parent = dirname(this.ctx.home).length + 1;
    return inside(before, this.ctx.home) || (before.length > parent && this.ctx.home.toLowerCase().startsWith(before));
  }

  /** The owner's commands stay with the owner. A job may only hand out work. */
  private refuseOwner(p: string, words: string[]): void {
    const at = ["rocket", "rocket-runner"].includes(p) ? 0 : words.findIndex((w, i) => i > 0 && i < 6 && /(^|[\\/])(rocket(-runner)?|cli\.[jt]s)$/.test(w));
    if (at < 0) return;
    const verbs = words.slice(at + 1).filter((w) => !w.startsWith("-"));
    const theirs = /cli\.[jt]s$/.test(words[at]!) && !/rocket/i.test(this.path(words[at]!)) ? ["approve", "deny", "owner-key"] : OWNER_COMMANDS;
    if (!TEXT_PROGRAMS.has(p) && verbs[0] !== "delegate" && has(verbs, ...theirs)) throw new Refusal(OFF_LIMITS);
  }

  // ---- what a command runs in turn ----

  private async nested(text: string, dialect: Dialect, depth: number): Promise<void> {
    if (depth >= DEPTH_MAX) throw new Refusal("this command is nested too deeply to check. Run its parts directly.");
    const [dir, back] = [this.dir, this.back];
    this.back = [...back];
    this.sources.push(text);
    await this.line(text, dialect, depth + 1);
    this.dir = dir;
    this.back = back;
  }

  /** Reads a shell script the command would run. A program in another language is out of reach for a reader like this. */
  private async script(name: string, dialect: Dialect, depth: number, isShell: boolean): Promise<void> {
    if (name === "/dev/fd/0" || /\.(m?[jt]s|py|rb|pl|exe)$/i.test(name)) return;
    const file = this.path(name);
    const s = statSync(file, { throwIfNoEntry: false });
    if (!s?.isFile()) {
      if (isShell) throw new Refusal(`the script ${name.slice(0, 200)} could not be read. Write it in one call, run it in the next, and name its path plainly.`);
      return;
    }
    if (s.size > SCRIPT_MAX) {
      if (isShell) throw new Refusal("that script is too large to check. Run the part you need.");
      return;
    }
    const text = readFileSync(file, "utf8");
    const otherLanguage = text.startsWith("#!") && !/^#!.*\b(ba|z|da)?sh\b/.test(text);
    if (otherLanguage || text.includes(String.fromCharCode(0))) return;
    return this.nested(text, dialect, depth);
  }

  /** `npm run deploy` is whatever package.json says it is, in this package or in another one of the repo. */
  private async packageScripts(p: string, rest: string[], depth: number): Promise<void> {
    const end = rest.indexOf("--");
    const mine = end < 0 ? rest : rest.slice(0, end);
    const at = mine.findIndex((w) => ["--prefix", "-C", "--dir", "--cwd"].includes(w));
    const dir = at >= 0 && mine[at + 1] ? this.path(mine[at + 1]!) : this.dir;
    const plain = mine.filter((w, i) => !w.startsWith("-") && !(at >= 0 && i === at + 1));
    const runs = has(plain, "run", "run-script");
    const elsewhere = ["turbo", "nx", "lerna"].includes(p) || some(mine, /^(-w|--workspaces?|--filter|-F|-r|--recursive)(=|$)/) || has(plain, "workspace", "workspaces");
    let names: string[];
    if (p === "node") names = mine.includes("--run") ? plain : mine.map((w) => /^--run=(.+)$/.exec(w)?.[1]).filter((x) => x !== undefined);
    else if (runs) names = plain.filter((w) => w !== "run" && w !== "run-script");
    else if (p === "npm") names = ["test", "t", "start", "stop", "restart"].includes(plain[0] ?? "") ? [plain[0] === "t" ? "test" : plain[0]!] : [];
    else names = NOT_SCRIPTS.has(plain[0] ?? "") ? [] : elsewhere ? plain : plain.slice(0, 1);
    if (!names.length) return;
    const here = scriptsIn(dir);
    if (!elsewhere && here && names.some((n) => Object.hasOwn(here, n))) return this.runScripts(dir, here, names, depth);
    const root = (await this.ctx.place(dir))?.root ?? dir;
    for (const d of packages(root, 3)) {
      const scripts = scriptsIn(d);
      if (scripts) await this.runScripts(d, scripts, names, depth);
    }
  }

  private async runScripts(dir: string, scripts: Record<string, unknown>, names: string[], depth: number): Promise<void> {
    const saved = this.dir;
    this.dir = dir;
    for (const s of names.flatMap((n) => [`pre${n}`, n, `post${n}`])) {
      const body = Object.hasOwn(scripts, s) ? scripts[s] : undefined;
      if (typeof body === "string") await this.nested(body, "sh", depth);
    }
    this.dir = saved;
  }

  /** The recipes of the targets a `make` call names, and of what they depend on. */
  private async makeTargets(rest: string[], depth: number): Promise<void> {
    const after = (flag: string) => (rest.includes(flag) ? rest[rest.indexOf(flag) + 1] : undefined);
    const dir = after("-C") ? this.path(after("-C")!) : this.dir;
    const file = [after("-f"), "GNUmakefile", "makefile", "Makefile"].filter((f) => f !== undefined).map((f) => resolve(dir, f)).find((f) => existsSync(f));
    if (!file || statSync(file).size > SCRIPT_MAX) return;
    const rules = new Map<string, { needs: string[]; lines: string[] }>();
    let open: { needs: string[]; lines: string[] }[] = [];
    for (const line of readFileSync(file, "utf8").replace(/\\\r?\n/g, " ").split(/\r?\n/)) {
      if (line.startsWith("\t")) {
        open.forEach((r) => r.lines.push(line.replace(/^\t[@+-]*/, "")));
        continue;
      }
      const m = /^([^\s#:=][^:=]*?)\s*::?(?!=)\s*([^=]*)$/.exec(line);
      if (!m) continue;
      open = m[1]!.split(/\s+/).map((name) => {
        const r = rules.get(name) ?? { needs: [], lines: [] };
        r.needs.push(...m[2]!.split(";")[0]!.split(/\s+/).filter(Boolean));
        rules.set(name, r);
        return r;
      });
    }
    const named = rest.filter((w, i) => !w.startsWith("-") && !w.includes("=") && !["-C", "-f", "-j"].includes(rest[i - 1] ?? ""));
    const queue = named.length ? named : [...rules.keys()].filter((k) => !k.startsWith(".")).slice(0, 1);
    const saved = this.dir;
    this.dir = dir;
    for (const seen = new Set<string>(); queue.length; ) {
      const name = queue.shift()!;
      const r = rules.get(name);
      if (!r || seen.has(name)) continue;
      seen.add(name);
      queue.push(...r.needs);
      for (const l of r.lines) await this.nested(l.replace(/\$\$/g, "$").replace(/\$\((\w+)\)/g, "$${$1}"), "sh", depth);
    }
    this.dir = saved;
  }

  // ---- gates ----

  private async gateFor(p: string, w: string[]): Promise<{ gate: string; dir: string; repo?: string } | null> {
    if (p !== "git") {
      const gate = builtInGate(p, w);
      if (!gate) return null;
      const at = w.indexOf("--cwd");
      const repo = p === "gh" ? ghTarget(w) : null;
      return { gate, dir: at >= 0 && w[at + 1] ? this.path(w[at + 1]!) : this.dir, ...(repo ? { repo } : {}) };
    }
    let dir = this.dir;
    let i = 0;
    for (; w[i]?.startsWith("-"); i++) {
      if (w[i] === "-C" && w[i + 1]) dir = this.path(w[++i]!, dir);
      else if (["-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"].includes(w[i]!)) i++;
    }
    const args = w.slice(i + 1);
    if (w[i] === "checkout" || w[i] === "switch") await this.checkout(w[i]!, args, dir);
    if (w[i] !== "push" || has(args, "--dry-run", "-n", "--help")) return null;
    return (await this.pushesProtected(args, dir)) ? { gate: "push-main", dir } : null;
  }

  private async checkout(verb: string, args: string[], dir: string): Promise<void> {
    const made = args.findIndex((a) => /^(-b|-B|-c|-C|--create|--orphan)$/.test(a));
    const name = made >= 0 ? args[made + 1] : args.find((a) => !a.startsWith("-") || a === "-");
    const files = made < 0 && args.includes("--") && args.at(-1) !== "--";
    if (files || name === undefined) return;
    if (name === "-" || name.includes("$")) this.switched = { dir, to: null };
    else if (made >= 0 || verb === "switch" || (await this.ctx.hasBranch(dir, name))) this.switched = { dir, to: [name] };
    // Neither a branch here nor surely a file: we may be on either branch afterwards.
    else this.switched = { dir, to: [...(await this.current(dir)), name] };
  }

  private async current(dir: string): Promise<string[]> {
    if (this.switched && inside(dir, this.switched.dir)) return this.switched.to ?? [];
    return this.ctx.branches(dir);
  }

  private async pushesProtected(args: string[], dir: string): Promise<boolean> {
    if (has(args, "--all", "--mirror", "--branches")) return true;
    const isProtected = (b: string) => this.ctx.gates.protectedBranches.includes(b);
    const places: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if (["-o", "--push-option", "--repo", "--receive-pack", "--exec"].includes(args[i]!)) i++;
      else if (!args[i]!.startsWith("-")) places.push(args[i]!);
    }
    const here = async () => {
      const branches = await this.current(dir);
      return branches.length === 0 || branches.some(isProtected);
    };
    if (places.length < 2) return here();
    for (const spec of places.slice(1)) {
      const to = spec.replace(/^\+/, "").split(":").at(-1)!.replace(/^refs\/heads\//, "");
      if (/[$*]/.test(to) || isProtected(to)) return true; // a name that cannot be read counts as protected
      if ((to === "HEAD" || to === "@") && (await here())) return true;
    }
    return false;
  }

  async hold(gate: string, dir: string, plain: string, repos: "*" | string[], target?: string): Promise<void> {
    if (repos !== "*" && repos.length === 0) return;
    const place = await this.ctx.place(dir);
    const repo = target ?? place?.repo;
    const known = target ? this.ctx.knows(target) : (place?.known ?? false);
    // A repo the config does not know has no place in the list either, so the gate holds.
    if (repos !== "*" && repo !== undefined && known && !repos.includes(repo)) return;
    const action = `${gate}:${(repo ?? "unknown").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 100)}`;
    const key = JSON.stringify([action, plain, place?.folder ?? dir, this.text, this.sources]);
    if (this.seen.has(key)) return;
    this.seen.add(key);
    const where = place?.folder ? `\nin folder: ${place.folder}` : place ? "" : `\nin folder: ${dir}`;
    this.found.push({
      kind: "gate", action, dir, key,
      detail: plain + where + (this.text === plain ? "" : `\nas part of:\n${this.text}`),
    });
  }
}

function scriptsIn(dir: string): Record<string, unknown> | null {
  try {
    const { scripts } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { scripts?: unknown };
    return isObject(scripts) ? scripts : null;
  } catch {
    return null;
  }
}

function* packages(dir: string, depth: number): Generator<string> {
  yield dir;
  if (depth === 0) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) if (e.isDirectory() && !e.name.startsWith(".") && !["node_modules", "dist", "build", "target", "vendor"].includes(e.name)) yield* packages(join(dir, e.name), depth - 1);
}

const OFF_LIMITS = "jobs may not touch Rocket's own settings, secrets or state, or run the owner's commands. No approval changes that.";

/** True when any text of the call names the Rocket folder by its full path, whatever is around it. */
function namesHome(text: string, home: string): boolean {
  const plain = (s: string) => s.replace(/["']/g, "").replace(/[\\/]+/g, "/").toLowerCase();
  let t = plain(text).replace(/(^|[\s=:>(])(~|\$home|\$\{home\}|\$env:userprofile|%userprofile%)(?=\/)/g, (_, before: string) => before + plain(homedir()));
  if (process.platform === "win32") t = t.replace(/(^|[\s=>(])\/([a-z])\//g, "$1$2:/");
  const h = plain(home);
  for (let i = t.indexOf(h); i >= 0; i = t.indexOf(h, i + 1)) if (!/^[\w.-]/.test(t.slice(i + h.length))) return true;
  return /\$\{?rocket_runner_home|env:rocket_runner_home|%rocket_runner_home%/.test(t);
}

/** Text that is only written or searched for, never opened or run. */
const CONTENT = new Set(["content", "contents", "new_string", "old_string", "edits", "new_source", "body", "text", "message", "description", "prompt"]);

function texts(v: unknown): string[] {
  if (typeof v === "string") return [v];
  if (typeof v !== "object" || v === null) return [];
  return Object.entries(v).flatMap(([k, x]) => (CONTENT.has(k) ? [] : texts(x)));
}

function touchesHome(call: ToolCall, home: string): boolean {
  if (inside(call.cwd, home)) return true;
  for (const v of Object.entries(call.input).flatMap(([k, x]) => (CONTENT.has(k) ? [] : texts(x)))) {
    if (namesHome(v, home)) return true;
    if (v.length < 1000 && !v.includes("\n") && inside(isAbsolute(v) ? v : resolve(call.cwd, v), home)) return true;
    // Codex sends a patch as one text, with a line for each file.
    for (const m of v.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm)) if (inside(resolve(call.cwd, (m[1] ?? m[2])!.trim()), home)) return true;
  }
  return false;
}

/** Everything about a call that needs the owner; none lets it run. The caller turns any other error into a refusal. */
export async function judge(call: ToolCall, ctx: GuardContext): Promise<Finding[]> {
  if (touchesHome(call, ctx.home)) return [{ kind: "refuse", reason: OFF_LIMITS }];
  const command = call.input.command ?? call.input.cmd;
  const isMcp = call.tool.startsWith("mcp__");
  const text = typeof command === "string" ? command : `${call.tool} ${JSON.stringify(call.input)}`;
  const j = new Judge(ctx, call.cwd, text);
  try {
    // Any tool that takes a command counts as a shell, whatever an agent's next version calls it.
    if (SHELL_TOOLS.has(call.tool) || (typeof command === "string" && call.tool !== "apply_patch")) {
      if (typeof command !== "string") throw new Refusal("the command could not be read.");
      await j.line(command, call.tool === "PowerShell" ? "powershell" : call.dialect);
    }
    if (isMcp) {
      const name = call.tool.split("__").at(-1)!;
      const hit = toolGate(name, call.input);
      const repo = typeof call.input.repo === "string" ? call.input.repo.split("/").at(-1) : undefined;
      if (hit?.gate === "send") {
        // The tool matters more than the repo here, so it goes into the action.
        const repos = ctx.gates.builtIn.send ?? "*";
        const place = repos === "*" ? null : await ctx.place(call.cwd);
        if (repos === "*" || (repos.length && (!place?.known || repos.includes(place.repo)))) {
          return [...j.found, { kind: "gate", action: `send:${name.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 100)}`, detail: text, key: JSON.stringify(["send", text]), dir: call.cwd }];
        }
      } else if (hit && !(hit.branch !== undefined && !ctx.gates.protectedBranches.includes(hit.branch))) {
        await j.hold(hit.gate, call.cwd, `${call.tool} ${JSON.stringify(call.input)}`, ctx.gates.builtIn[hit.gate] ?? "*", repo);
      }
    }
  } catch (e) {
    if (e instanceof Refusal) return [{ kind: "refuse", reason: e.message }];
    throw e;
  }
  return j.found;
}
