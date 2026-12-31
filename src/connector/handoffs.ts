// A small mailbox between the agents connected here, for example a chat agent handing work to a coding session.
// The sender is always the caller's own credential name, never something the caller typed.
import { cap, serial } from "../util.ts";
import type { Docs } from "./docs.ts";

export const HANDOFF_KINDS = ["request", "status", "result", "note"] as const;
export const HANDOFF_TEXT_MAX = 4000;
const UNREAD_MAX = 100;
const KEEP_MAX = 500;
const KEEP_MS = 30 * 24 * 3600_000;

export interface Handoff {
  seq: number;
  at: string;
  from: string;
  to: string;
  kind: (typeof HANDOFF_KINDS)[number];
  text: string;
  about?: number;
  ackedAt?: string;
}

export class Handoffs {
  private items: Handoff[] = [];
  private next = 1;
  private readonly docs: Docs;
  private readonly now: () => number;
  private readonly write = serial();

  constructor(docs: Docs, now: () => number) {
    this.docs = docs;
    this.now = now;
  }

  async load(): Promise<void> {
    const d = await this.docs.get<{ next: number; items: Handoff[] }>("handoffs");
    if (d) ({ next: this.next, items: this.items } = d);
  }

  private save(): Promise<void> {
    const oldest = new Date(this.now() - KEEP_MS).toISOString();
    this.items = this.items.filter((h) => h.at > oldest);
    // Unread messages are never dropped for space: UNREAD_MAX bounds them at the door.
    let extra = this.items.length - KEEP_MAX;
    if (extra > 0) this.items = this.items.filter((h) => !h.ackedAt || extra-- <= 0);
    return this.write(() => this.docs.put("handoffs", { next: this.next, items: this.items }));
  }

  async send(from: string, to: string, kind: Handoff["kind"], text: string, about?: number): Promise<Handoff> {
    if (this.items.filter((h) => h.to === to && !h.ackedAt).length >= UNREAD_MAX) throw new Error(`${to} has ${UNREAD_MAX} unread messages`);
    if (about !== undefined && !this.items.some((h) => h.seq === about && (h.from === from || h.to === from))) throw new Error(`no message ${about} to or from you`);
    const h: Handoff = { seq: this.next++, at: new Date(this.now()).toISOString(), from, to, kind, text: cap(text, HANDOFF_TEXT_MAX), ...(about ? { about } : {}) };
    this.items.push(h);
    await this.save();
    return h;
  }

  read(me: string, box: "inbox" | "sent", unread: boolean, limit: number): Handoff[] {
    return this.items.filter((h) => (box === "inbox" ? h.to : h.from) === me && (!unread || !h.ackedAt)).slice(-limit);
  }

  async ack(me: string, seq: number): Promise<Handoff> {
    const h = this.items.find((x) => x.seq === seq && x.to === me);
    if (!h) throw new Error(`no message ${seq} addressed to you`);
    h.ackedAt ??= new Date(this.now()).toISOString();
    await this.save();
    return h;
  }
}
