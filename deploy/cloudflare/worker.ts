// The relay as a Cloudflare Worker. One Durable Object holds the connector, since polls, replies and callers have to
// meet in one place.
import { Connector } from "../../src/connector/connector.ts";
import type { Docs } from "../../src/connector/docs.ts";

interface Storage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
}
interface State {
  storage: Storage;
  blockConcurrencyWhile(task: () => Promise<void>): void;
}
interface Env {
  RELAY: { idFromName(name: string): unknown; get(id: unknown): { fetch(r: Request): Promise<Response> } };
  /** Public address of this Worker, without a path. */
  PUBLIC_URL: string;
  /** From `rocket-runner owner-key --hash`. */
  OWNER_KEY_HASH: string;
}

// One stored value has a size limit, so a document is kept in pieces under it.
const PIECE = 500_000;

class StorageDocs implements Docs {
  private readonly storage: Storage;
  constructor(storage: Storage) {
    this.storage = storage;
  }
  async get<T>(name: string): Promise<T | undefined> {
    const count = await this.storage.get<number>(name);
    if (count === undefined) return undefined;
    const pieces = await Promise.all(Array.from({ length: count }, (_, i) => this.storage.get<string>(`${name}#${i}`)));
    return JSON.parse(pieces.join("")) as T;
  }
  async put(name: string, value: unknown): Promise<void> {
    const text = JSON.stringify(value);
    const count = Math.ceil(text.length / PIECE);
    const before = (await this.storage.get<number>(name)) ?? 0;
    // Writes started together are stored together or not at all.
    const writes: Promise<unknown>[] = [this.storage.put(name, count)];
    for (let i = 0; i < count; i++) writes.push(this.storage.put(`${name}#${i}`, text.slice(i * PIECE, (i + 1) * PIECE)));
    for (let i = count; i < before; i++) writes.push(this.storage.delete(`${name}#${i}`));
    await Promise.all(writes);
  }
  async delete(name: string): Promise<void> {
    const count = (await this.storage.get<number>(name)) ?? 0;
    await Promise.all([this.storage.delete(name), ...Array.from({ length: count }, (_, i) => this.storage.delete(`${name}#${i}`))]);
  }
}

export class Relay {
  private readonly connector: Connector;

  constructor(state: State, env: Env) {
    this.connector = new Connector({
      docs: new StorageDocs(state.storage), origin: () => env.PUBLIC_URL.replace(/\/+$/, ""), ownerKeyHash: () => env.OWNER_KEY_HASH, log: (l) => console.log(l),
    });
    state.blockConcurrencyWhile(() => this.connector.load());
  }

  fetch(request: Request): Promise<Response> {
    return this.connector.fetch(request);
  }
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return env.RELAY.get(env.RELAY.idFromName("relay")).fetch(request);
  },
};
