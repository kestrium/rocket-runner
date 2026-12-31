// Who may do what. Every credential is a random 256-bit value (the owner key: at least 128) and only its SHA-256
// is stored, so a leaked state file does not leak access. Lookups are by hash, so there is nothing to time.
import { NAME_RE } from "../contract.ts";
import { randomToken, serial, sha256 } from "../util.ts";
import type { Docs } from "./docs.ts";

export const SCOPES = {
  "jobs:read": "See jobs, their output and the computer's status",
  "jobs:write": "Start, message and cancel jobs. A job can do on this computer what you can do",
  approve: "Approve held actions (deploys, merges, pushes to main)",
  handoff: "Exchange messages with your other agents",
} as const;
export type Scope = keyof typeof SCOPES;
export const ALL_SCOPES = Object.keys(SCOPES) as Scope[];
/** Everything except approving: an agent should not hold the key to its own gate unless you say so. */
export const DEFAULT_SCOPES: Scope[] = ALL_SCOPES.filter((s) => s !== "approve");

export const ACCESS_TTL = 3600_000;
export const REFRESH_TTL = 60 * 24 * 3600_000;
const RETRY_MS = 30_000;
export const CODE_TTL = 60_000;
export const SESSION_TTL = 12 * 3600_000;
const CLIENTS_MAX = 200;
const CLIENT_KEEP_MS = 10 * 60_000; // time to finish signing in

export interface Caller {
  name: string;
  scopes: Scope[];
}

interface StaticToken {
  kind: "client" | "runner";
  name: string;
  scopes: Scope[];
  createdAt: number;
}

export interface OAuthClient {
  name: string;
  redirectUris: string[];
  createdAt: number;
}

interface Grant {
  clientId: string;
  name: string;
  scopes: Scope[];
  createdAt: number;
  access: string;
  accessUntil: number;
  refresh: string;
  refreshUntil: number;
  /** Hashes of refresh tokens already exchanged. Seeing one again means a copy leaked. */
  spent: string[];
}

export interface Code {
  clientId: string;
  redirectUri: string;
  challenge: string;
  scopes: Scope[];
  name: string;
  until: number;
}

interface AccessDoc {
  tokens: Record<string, StaticToken>;
  clients: Record<string, OAuthClient>;
  grants: Record<string, Grant>;
  codes: Record<string, Code>;
  sessions: Record<string, { until: number; key: string }>;
}

export interface Credential {
  id: string;
  kind: "token" | "runner" | "app";
  name: string;
  scopes: Scope[];
  createdAt: number;
}

export interface TokenPair {
  access: string;
  refresh: string;
  scopes: Scope[];
}

export class Access {
  private doc: AccessDoc = { tokens: {}, clients: {}, grants: {}, codes: {}, sessions: {} };
  private readonly docs: Docs;
  private readonly now: () => number;
  private readonly queue = serial();
  /** The latest pair of each grant, kept in memory for as long as a repeated refresh gets the same answer. */
  private readonly recent = new Map<string, { hash: string; pair: TokenPair; until: number }>();

  constructor(docs: Docs, now: () => number) {
    this.docs = docs;
    this.now = now;
  }

  async load(): Promise<void> {
    this.doc = { ...this.doc, ...(await this.docs.get<AccessDoc>("access")) };
  }

  private save(): Promise<void> {
    const t = this.now();
    for (const [k, c] of Object.entries(this.doc.codes)) if (c.until < t) delete this.doc.codes[k];
    for (const [k, s] of Object.entries(this.doc.sessions)) if (!(s.until >= t)) delete this.doc.sessions[k];
    for (const [k, g] of Object.entries(this.doc.grants)) if (g.refreshUntil < t) delete this.doc.grants[k];
    return this.queue(() => this.docs.put("access", this.doc));
  }

  // ---- fixed tokens: one per app that can send a header, one per remote runner ----

  async createToken(kind: "client" | "runner", name: string, scopes: Scope[] = DEFAULT_SCOPES): Promise<string> {
    if (!NAME_RE.test(name)) throw new Error("a name is 1 to 40 characters: lowercase letters, digits, - and _");
    if (this.list().some((c) => c.name === name)) throw new Error(`the name ${name} is taken; revoke it first`);
    const token = randomToken(kind === "client" ? "rkt_" : "rkd_");
    this.doc.tokens[await sha256(token)] = { kind, name, scopes: kind === "client" ? scopes : [], createdAt: this.now() };
    await this.save();
    return token;
  }

  /** The runner a token belongs to. The name comes from the token, never from the request. */
  async runner(token: string): Promise<string | null> {
    const t = this.doc.tokens[await sha256(token)];
    return t?.kind === "runner" ? t.name : null;
  }

  async caller(token: string): Promise<Caller | null> {
    const hash = await sha256(token);
    const t = this.doc.tokens[hash];
    if (t) return t.kind === "client" ? { name: t.name, scopes: t.scopes } : null;
    for (const g of Object.values(this.doc.grants)) {
      if (g.access === hash) return g.accessUntil > this.now() ? { name: g.name, scopes: g.scopes } : null;
    }
    return null;
  }

  list(): Credential[] {
    const fixed = Object.entries(this.doc.tokens).map(([id, t]): Credential => ({
      id, kind: t.kind === "runner" ? "runner" : "token", name: t.name, scopes: t.scopes, createdAt: t.createdAt,
    }));
    const apps = Object.entries(this.doc.grants).map(([id, g]): Credential => ({ id, kind: "app", name: g.name, scopes: g.scopes, createdAt: g.createdAt }));
    return [...fixed, ...apps];
  }

  async revoke(idOrName: string): Promise<boolean> {
    const hit = this.list().find((c) => c.id === idOrName || c.name === idOrName);
    if (!hit) return false;
    delete this.doc.tokens[hit.id];
    delete this.doc.grants[hit.id];
    await this.save();
    return true;
  }

  // ---- OAuth clients, codes and grants ----

  async addClient(name: string, redirectUris: string[]): Promise<{ id: string; client: OAuthClient }> {
    const ids = Object.keys(this.doc.clients);
    if (ids.length >= CLIENTS_MAX) {
      // Registration is open, so old registrations nobody ever approved make room for new ones.
      const used = new Set(Object.values(this.doc.grants).map((g) => g.clientId));
      const stale = ids.filter((id) => !used.has(id) && this.now() - this.doc.clients[id]!.createdAt > CLIENT_KEEP_MS).sort((a, b) => this.doc.clients[a]!.createdAt - this.doc.clients[b]!.createdAt)[0];
      if (!stale) throw new Error("too many apps are signing in; try again in a few minutes");
      delete this.doc.clients[stale];
    }
    const id = randomToken("app_", 16);
    const client = { name, redirectUris, createdAt: this.now() };
    this.doc.clients[id] = client;
    await this.save();
    return { id, client };
  }

  client(id: string): OAuthClient | undefined {
    return Object.hasOwn(this.doc.clients, id) ? this.doc.clients[id] : undefined;
  }

  async addCode(code: Omit<Code, "until">): Promise<string> {
    const value = randomToken("rkc_");
    this.doc.codes[await sha256(value)] = { ...code, until: this.now() + CODE_TTL };
    await this.save();
    return value;
  }

  /** A code works once, right or wrong. */
  async takeCode(value: string): Promise<Code | null> {
    const hash = await sha256(value);
    const code = this.doc.codes[hash];
    if (!code) return null;
    delete this.doc.codes[hash];
    await this.save();
    return code.until > this.now() ? code : null;
  }

  async grant(clientId: string, name: string, scopes: Scope[]): Promise<TokenPair> {
    let unique = name;
    for (let n = 2; this.list().some((c) => c.name === unique); n++) unique = `${name.slice(0, 36)}-${n}`;
    const pair = { access: randomToken("rka_"), refresh: randomToken("rkr_"), scopes };
    const t = this.now();
    this.doc.grants[randomToken("g_", 12)] = {
      clientId, name: unique, scopes, createdAt: t, spent: [],
      access: await sha256(pair.access), accessUntil: t + ACCESS_TTL,
      refresh: await sha256(pair.refresh), refreshUntil: t + REFRESH_TTL,
    };
    await this.save();
    return pair;
  }

  /** Swaps a refresh token for a new pair. A token used twice ends the grant: one of the two holders is not the app. */
  async refresh(clientId: string, token: string): Promise<TokenPair | null> {
    const hash = await sha256(token);
    const fresh = { access: randomToken("rka_"), refresh: randomToken("rkr_") };
    // Everything that waits comes first, so that two refreshes at once cannot pass each other below.
    const [access, refresh] = [await sha256(fresh.access), await sha256(fresh.refresh)];
    for (const [id, g] of Object.entries(this.doc.grants)) {
      if (g.clientId !== clientId) continue;
      const t = this.now();
      if (g.spent.includes(hash)) {
        // The answer to a refresh can get lost, and some apps refresh twice at once: for a moment both get the same pair.
        const last = this.recent.get(id);
        if (last?.hash === hash && last.until > t) return last.pair;
        if (g.spent.at(-1) === hash && t - (g.accessUntil - ACCESS_TTL) < RETRY_MS) return null; // a restart in between
        delete this.doc.grants[id];
        await this.save();
        return null;
      }
      if (g.refresh !== hash || g.refreshUntil < t) continue;
      Object.assign(g, { access, accessUntil: t + ACCESS_TTL, refresh, refreshUntil: t + REFRESH_TTL, spent: [...g.spent, hash].slice(-50) });
      const pair = { ...fresh, scopes: g.scopes };
      for (const [k, r] of this.recent) if (r.until <= t) this.recent.delete(k);
      this.recent.set(id, { hash, pair, until: t + RETRY_MS });
      await this.save();
      return pair;
    }
    return null;
  }

  // ---- the owner's browser session: good for the owner key it was made with, and no other ----

  async addSession(key: string): Promise<string> {
    const value = randomToken("rks_");
    this.doc.sessions[await sha256(value)] = { until: this.now() + SESSION_TTL, key };
    await this.save();
    return value;
  }

  async session(value: string, key: string): Promise<boolean> {
    const s = this.doc.sessions[await sha256(value)];
    return s !== undefined && s.until > this.now() && s.key === key;
  }

  async endSession(value: string): Promise<void> {
    delete this.doc.sessions[await sha256(value)];
    await this.save();
  }
}
