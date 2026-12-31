#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { HostStatus, JobView } from "./contract.ts";
import { HOOK, newOwnerKey, ownerCommand, ownerHash, startApp } from "./node/app.ts";
import { doctor } from "./node/doctor.ts";
import { watch } from "./node/watch.ts";
import { homeDir, loadConfig, loadSecrets } from "./runner/config.ts";
import { findProgram } from "./runner/exec.ts";
import { errorText } from "./util.ts";
import { VERSION } from "./version.ts";

const HELP = `rocket-runner ${VERSION}: run coding agents on this computer from any MCP client

  rocket-runner init [--projects <folder>]   make the settings and your owner key
  rocket-runner start [--tunnel]             run it (stop with Ctrl+C); --tunnel gets a temporary public address
  rocket-runner doctor                       check that everything works
  rocket-runner status                       agents, jobs and what waits for you
  rocket-runner watch [--json] [--dry-run]   report problems only; silent when healthy (exit 0), exit 1 otherwise
                [--disk-gb 20] [--hold-min 60] [--stall-min 5] [--cooldown-min 60]

  rocket-runner approve <job> <hold>         allow one held action
  rocket-runner deny <job> <hold>            refuse it
  rocket-runner pause | resume               stop or go on starting jobs
  rocket-runner clean [--days 7]             remove worktrees of jobs that ended

  rocket-runner token create <name> [--scopes a,b] [--runner]
  rocket-runner token list | revoke <name>   connections and their permissions
  rocket-runner owner-key                    replace your owner key (--hash prints its hash)
  rocket-runner service                      how to start it when you sign in
  rocket-runner relay [--host 0.0.0.0]       run only the connector, for other computers

Settings live in ${homeDir()} (change it with ROCKET_RUNNER_HOME).`;

const out = (s = ""): void => void process.stdout.write(s + "\n");
const log = (line: string) => out(`${new Date().toISOString().slice(0, 19).replace("T", " ")}  ${line}`);

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    projects: { type: "string" }, scopes: { type: "string" }, runner: { type: "boolean" }, days: { type: "string" }, host: { type: "string" },
    agent: { type: "string" }, model: { type: "string" }, title: { type: "string" }, "prompt-file": { type: "string" }, help: { type: "boolean", short: "h" }, version: { type: "boolean", short: "v" }, hash: { type: "boolean" }, tunnel: { type: "boolean" },
    json: { type: "boolean" }, "dry-run": { type: "boolean" }, "disk-gb": { type: "string" }, "hold-min": { type: "string" }, "stall-min": { type: "string" }, "cooldown-min": { type: "string" },
  },
});
const [command = "", ...args] = positionals;

function need(v: string | undefined, what: string): string {
  if (!v) throw new Error(`${what} is missing; see: rocket-runner --help`);
  return v;
}

function showKey(key: string): void {
  out("Your owner key. It approves held actions and lets apps connect, so keep it in a password manager.");
  out(`It is shown only now:\n\n  ${key}\n`);
}

async function init(): Promise<void> {
  const home = homeDir();
  const file = join(home, "config.json");
  if (existsSync(file)) throw new Error(`${file} exists already; edit it, or run: rocket-runner owner-key`);
  const agents = ["claude", "codex"].filter((a) => findProgram(a));
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const projects = opt.projects ?? ["projects", "code", "src", "dev", "repos"].map((d) => join(homedir(), d)).find(existsSync) ?? "~/projects";
  const config = { projectsDir: projects, slots: 2, agents: Object.fromEntries((agents.length ? agents : ["claude"]).map((a) => [a, {}])) };
  writeFileSync(file, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
  const key = await newOwnerKey(home);
  out(`Wrote ${file}`);
  out(`  projects folder: ${projects}`);
  out(`  agents: ${agents.join(", ") || "none found yet; install Claude Code or Codex"}\n`);
  showKey(key);
  out("Next: rocket-runner doctor, then rocket-runner start");
}

async function run(relayOnly: boolean): Promise<void> {
  const cfg = loadConfig();
  if (opt.tunnel) cfg.tunnel = true;
  const app = await startApp({ cfg, secrets: loadSecrets(cfg.home), log, relayOnly, ...(opt.host ? { host: opt.host } : {}) });
  if (app.url) {
    log(`MCP address: ${app.url}/mcp`);
    log(`Console:     ${app.url}/console`);
    if (/^http:/.test(app.url)) log("Only this computer can reach that. For clients elsewhere, set publicUrl or use --tunnel.");
  } else log(`${cfg.name} works through ${cfg.relay}`);
  let ending = false;
  const end = () => {
    if (ending) process.exit(1);
    ending = true;
    log("stopping; jobs go on after the next start");
    void app.stop().then(() => process.exit(0));
  };
  process.on("SIGINT", end);
  process.on("SIGTERM", end);
  process.on("SIGHUP", end); // the terminal was closed
}

function showStatus(s: { url: string | null; relay: string | null; computers: { name: string; online: boolean }[]; host?: HostStatus; jobs?: JobView[] }): void {
  out(s.url ? `${s.url}/mcp` : `through ${s.relay}`);
  if (!s.host) return s.computers.forEach((c) => out(`${c.name}: ${c.online ? "online" : "offline"}`));
  for (const a of s.host.agents) out(`${a.name}: ${a.ready ? "ready" : "not ready"}, ${a.detail}${a.guarded ? "" : " (not guarded)"}`);
  out(`jobs running: ${s.host.slots.used} of ${s.host.slots.max}`);
  s.host.alerts.forEach((a) => out(`! ${a}`));
  for (const j of (s.jobs ?? []).filter((x, i) => i < 10 || x.holds.length)) {
    out(`\n${j.id}  ${j.state}  ${j.repo}  ${j.title}`);
    for (const h of j.holds) out(`  held: ${h.action}\n    ${h.detail.replace(/\n/g, "\n    ")}\n    rocket-runner approve ${j.id} ${h.id}`);
  }
}

async function token(): Promise<void> {
  const home = homeDir();
  const [verb, name] = args;
  if (verb === "create") {
    const r = (await ownerCommand(home, "token.create", {
      name: need(name, "a name"), kind: opt.runner ? "runner" : "client", ...(opt.scopes ? { scopes: opt.scopes.split(",").map((s) => s.trim()) } : {}),
    })) as { token: string };
    out(`Shown only now:\n\n  ${r.token}\n`);
    out(opt.runner ? "Put it in secrets.env on that computer: RELAY_TOKEN=<token>" : "The app sends it as a header: Authorization: Bearer <token>");
  } else if (verb === "revoke") {
    await ownerCommand(home, "token.revoke", { name: need(name, "a name") });
    out(`${name} can no longer connect`);
  } else if (verb === "list" || verb === undefined) {
    const { credentials } = (await ownerCommand(home, "token.list")) as { credentials: { name: string; kind: string; scopes: string[] }[] };
    for (const c of credentials) out(`${c.name}  ${c.kind}  ${c.scopes.join(", ") || "runs jobs"}`);
    if (!credentials.length) out("nothing is connected");
  } else throw new Error(`unknown command token ${verb}`);
}

async function delegate(): Promise<void> {
  const [url, token] = [process.env.ROCKET_HOOK_URL, process.env.ROCKET_JOB_TOKEN];
  if (!url || !token) throw new Error("only a running Rocket Runner job can use this");
  const r = await fetch(new URL("/delegate", url), {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ agent: need(opt.agent, "--agent"), model: opt.model ?? "", title: need(opt.title, "--title"), prompt: readFileSync(need(opt["prompt-file"], "--prompt-file"), "utf8") }),
  });
  const v = (await r.json()) as { id?: string; error?: string };
  if (!r.ok) throw new Error(v.error ?? "the runner refused");
  out(`Handed out as ${v.id}. End your turn; the result arrives as a message.`);
}

function service(): void {
  const [node, cli] = [process.execPath, fileURLToPath(import.meta.url)];
  if (process.platform === "win32") {
    out("In a terminal, make a task that starts Rocket when you sign in:\n");
    out(`  schtasks /Create /TN RocketRunner /SC ONLOGON /RL LIMITED /TR "conhost.exe --headless \\"${node}\\" \\"${cli}\\" start"\n`);
    out("Start it now:  schtasks /Run /TN RocketRunner\nRemove it:     schtasks /Delete /TN RocketRunner");
  } else if (process.platform === "darwin") {
    out("Save this as ~/Library/LaunchAgents/rocket-runner.plist, then run: launchctl load ~/Library/LaunchAgents/rocket-runner.plist\n");
    out(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>rocket-runner</string>
  <key>ProgramArguments</key><array><string>${node}</string><string>${cli}</string><string>start</string></array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${process.env.PATH}</string></dict>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${join(homeDir(), "rocket-runner.log")}</string>
  <key>StandardErrorPath</key><string>${join(homeDir(), "rocket-runner.log")}</string>
</dict></plist>`);
  } else {
    out("Save this as ~/.config/systemd/user/rocket-runner.service, then run: systemctl --user enable --now rocket-runner\n");
    out(`[Unit]
Description=Rocket Runner
After=network-online.target

[Service]
ExecStart="${node}" "${cli}" start
Environment="PATH=${process.env.PATH}"
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target`);
  }
}

async function main(): Promise<void> {
  if (opt.version) return out(VERSION);
  if (opt.help || command === "" || command === "help") return out(HELP);
  const home = homeDir();
  switch (command) {
    case "init": return init();
    case "start": return run(false);
    case "relay": return run(true);
    case "doctor": {
      const cfg = loadConfig();
      const ok = await doctor(cfg, loadSecrets(home), HOOK, out);
      process.exitCode = ok ? 0 : 1;
      return;
    }
    case "status": return showStatus((await ownerCommand(home, "status")) as Parameters<typeof showStatus>[0]);
    case "watch": {
      const num = (v: string | undefined, name: string) => {
        if (v === undefined) return undefined;
        const n = Number(v);
        if (!v.trim() || !Number.isFinite(n) || n < 0) throw new Error(`${name} must be a number of 0 or more`);
        return n;
      };
      process.exitCode = await watch({
        home, out, json: opt.json === true, dryRun: opt["dry-run"] === true,
        thresholds: {
          minDiskGb: num(opt["disk-gb"], "--disk-gb"), holdMinutes: num(opt["hold-min"], "--hold-min"),
          stallMinutes: num(opt["stall-min"], "--stall-min"), cooldownMinutes: num(opt["cooldown-min"], "--cooldown-min"),
        },
      });
      return;
    }
    case "approve":
    case "deny": {
      const r = (await ownerCommand(home, "decide", { job: need(args[0], "the job id"), hold: need(args[1], "the hold id"), allow: command === "approve" })) as { job: JobView };
      return out(`${command === "approve" ? "approved" : "denied"}; the job is ${r.job.state}`);
    }
    case "pause":
    case "resume":
      await ownerCommand(home, command);
      return out(command === "pause" ? "paused: running jobs finish their turn, no new turn starts" : "going on");
    case "clean": {
      const { lines } = (await ownerCommand(home, "clean", { days: Number(opt.days ?? 7) })) as { lines: string[] };
      return out(lines.join("\n") || "nothing to remove");
    }
    case "token": return token();
    case "owner-key":
      if (opt.hash) return out(ownerHash(home));
      showKey(await newOwnerKey(home));
      return out("The old key and every console sign-in stop working now. Apps that are connected stay connected. A relay on Cloudflare needs the new hash: rocket-runner owner-key --hash");
    case "service": return service();
    case "delegate": return delegate();
    default: throw new Error(`unknown command ${command}; see: rocket-runner --help`);
  }
}

main().catch((e) => {
  process.stderr.write(`rocket-runner: ${errorText(e)}\n`);
  process.exitCode = 1;
});
