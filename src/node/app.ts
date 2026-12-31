// What runs on a computer: the runner with its connector built in, the runner alone for use with a relay, or the
// connector alone (the relay itself).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ALL_SCOPES, Access, DEFAULT_SCOPES } from "../connector/access.ts";
import type { Credential, Scope } from "../connector/access.ts";
import { Connector } from "../connector/connector.ts";
import { checkGateRepos } from "../runner/config.ts";
import type { Config } from "../runner/config.ts";
import { Control, askRunning } from "../runner/control.ts";
import { localLink, remoteLink } from "../runner/link.ts";
import { repoDirs } from "../runner/repos.ts";
import { Runner } from "../runner/runner.ts";
import { randomToken, sha256 } from "../util.ts";
import { FileDocs } from "./file-docs.ts";
import { serve } from "./http.ts";
import { quickTunnel } from "./tunnel.ts";

export interface App {
  /** Where the connector answers, or null when a relay does. */
  url: string | null;
  port: number | null;
  stop(): Promise<void>;
}

// The same module runs from source (.ts) and from the package (.js). Node reads forward slashes on Windows too, and
// they survive every shell an agent might run its hook with.
const beside = (name: string) => fileURLToPath(new URL(name + (import.meta.url.endsWith(".ts") ? ".ts" : ".js"), import.meta.url)).replace(/\\/g, "/");
export const HOOK = `node "${beside("../runner/hook")}"`;
export const DELEGATE = `node "${beside("../cli")}" delegate`;

const connectorDir = (home: string) => join(home, "connector");

/** Makes a new owner key and stores only its hash. */
export async function newOwnerKey(home: string): Promise<string> {
  const key = randomToken("rko_");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(join(home, "owner.json"), JSON.stringify({ hash: await sha256(key) }), { mode: 0o600 });
  return key;
}

export function ownerHash(home: string): string {
  const file = join(home, "owner.json");
  if (!existsSync(file)) throw new Error("there is no owner key yet; run: rocket-runner owner-key");
  return (JSON.parse(readFileSync(file, "utf8")) as { hash: string }).hash;
}

interface Tokens {
  list(): Credential[];
  createToken(kind: "client" | "runner", name: string, scopes: Scope[]): Promise<string>;
  revoke(name: string): Promise<boolean>;
}

async function tokenCommand(t: Tokens, op: string, args: Record<string, unknown>): Promise<object> {
  const name = typeof args.name === "string" ? args.name : "";
  if (op === "token.list") return { credentials: t.list() };
  if (op === "token.revoke") {
    if (!(await t.revoke(name))) throw new Error(`nothing is connected under the name ${name}`);
    return { revoked: name };
  }
  if (op === "token.create") {
    const scopes = Array.isArray(args.scopes) ? (args.scopes as string[]) : DEFAULT_SCOPES;
    const odd = scopes.find((s) => !(ALL_SCOPES as string[]).includes(s));
    if (odd) throw new Error(`unknown permission ${odd}; there is ${ALL_SCOPES.join(", ")}`);
    return { token: await t.createToken(args.kind === "runner" ? "runner" : "client", name, scopes as Scope[]) };
  }
  throw new Error(`unknown command ${op}`);
}

/** The owner's commands: against the running process, or for tokens against the files when nothing runs. */
export async function ownerCommand(home: string, op: string, args: Record<string, unknown> = {}): Promise<any> {
  const answer = await askRunning(home, op, args);
  if (answer) return answer;
  if (!op.startsWith("token.")) throw new Error("Rocket is not running; start it with: rocket-runner start");
  const access = new Access(new FileDocs(connectorDir(home)), Date.now);
  await access.load();
  return tokenCommand(access, op, args);
}

export async function startApp(o: {
  cfg: Config;
  secrets: Record<string, string>;
  log(line: string): void;
  /** Only the connector, for other computers to connect to. */
  relayOnly?: boolean;
  host?: string;
}): Promise<App> {
  const { cfg, log } = o;
  const embedded = !cfg.relay || o.relayOnly === true;
  if (await askRunning(cfg.home, "status").catch(() => true)) throw new Error(`Rocket is already running with ${cfg.home}`);
  mkdirSync(cfg.home, { recursive: true, mode: 0o700 });
  if (!o.relayOnly) checkGateRepos(cfg.gates, [...repoDirs(cfg).keys()]);
  if (o.relayOnly && !cfg.publicUrl && !cfg.tunnel) throw new Error("a relay needs publicUrl in its config");
  if (!embedded && !o.secrets.RELAY_TOKEN) {
    throw new Error(`put RELAY_TOKEN=rkd_... in ${join(cfg.home, "secrets.env")}; create it on the relay with: rocket-runner token create ${cfg.name} --runner`);
  }

  let port: number | null = null;
  let url: string | null = null;
  const closers: (() => unknown)[] = [];
  if (embedded) ownerHash(cfg.home); // a missing key stops the start, not the first sign-in
  const connector = embedded
    ? new Connector({
        docs: new FileDocs(connectorDir(cfg.home)), origin: () => url ?? `http://localhost:${port}`, ownerKeyHash: () => ownerHash(cfg.home), log,
        ...(cfg.allowedOrigins ? { allowedOrigins: cfg.allowedOrigins } : {}),
      })
    : null;
  const runner: Runner | null = o.relayOnly ? null : new Runner({ cfg, secrets: o.secrets, hook: HOOK, delegate: DELEGATE, hookUrl: () => control.hookUrl, log });

  const admin = async (op: string, args: Record<string, unknown>): Promise<unknown> => {
    if (op === "status") {
      return { url, relay: cfg.relay ?? null, computers: connector?.hub.nodeViews() ?? [], ...(runner ? { host: runner.host(), jobs: runner.manager.views() } : {}) };
    }
    if (op.startsWith("token.")) {
      if (!connector) throw new Error("this runner uses a relay; manage tokens there");
      return tokenCommand({ list: () => connector.access.list(), createToken: (k, n, s) => connector.access.createToken(k, n, s), revoke: (n) => connector.revoke(n) }, op, args);
    }
    if (!runner) throw new Error("no jobs run here; this is a relay");
    const m = runner.manager;
    if (op === "decide") return { job: m.decide(String(args.job), String(args.hold), args.allow === true, "owner") };
    if (op === "clean") return { lines: await m.clean(Number(args.days ?? 7)) };
    if (op !== "pause" && op !== "resume") throw new Error(`unknown command ${op}`);
    m.paused = op === "pause";
    m.pump();
    return { paused: m.paused };
  };
  const control: Control = new Control(cfg.home, runner?.manager ?? null, admin);

  const stop = async () => {
    await runner?.stop();
    for (const c of closers.reverse()) await c();
  };
  try {
    await control.listen();
    closers.push(() => control.close());
    await connector?.load();
    // Before anything slow: from here on the owner's commands reach this process and no longer change its files.
    control.publish();
    if (connector) {
      const http = await serve((r) => connector.fetch(r), { port: cfg.port, host: o.host ?? "127.0.0.1", hosts: () => (url ? [new URL(url).hostname] : []), log });
      closers.push(() => http.close());
      port = http.port;
      url = cfg.publicUrl ?? `http://localhost:${port}`;
      if (cfg.tunnel) {
        const t = await quickTunnel(port, () => log("the tunnel stopped; restart Rocket to get a new address"));
        closers.push(() => t.close());
        url = t.url;
      }
    }
    await runner?.start(connector ? localLink(connector.hub, cfg.name) : remoteLink(cfg.relay!, o.secrets.RELAY_TOKEN!));
  } catch (e) {
    await stop();
    throw e;
  }
  return { url, port, stop };
}
